package gateway

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"issh-server/internal/api"
)

var upgrader = websocket.Upgrader{
	CheckOrigin: func(r *http.Request) bool { return true },
}

const maxPendingPtyBytes = 256 * 1024

type sshSession struct {
	id             string
	userID         string
	client         *ssh.Client
	ptySession     *ssh.Session
	ptyStdin       io.WriteCloser
	sftpMu         sync.Mutex
	sftpClient     *sftp.Client
	metricsMu      sync.Mutex
	metricsTracker *metricsTracker
	lastActive     time.Time
	connID         string
	sendFn         func(wsMessage)
	pendingBuf     []byte
	closed         bool
	mu             sync.Mutex
}

func (s *sshSession) touch() {
	s.mu.Lock()
	s.lastActive = time.Now()
	s.mu.Unlock()
}

func (s *sshSession) emitPty(chunk []byte) {
	s.mu.Lock()
	s.lastActive = time.Now()
	fn := s.sendFn
	if fn == nil {
		// Client WebSocket temporarily detached (e.g. mobile browser backgrounded):
		// buffer output so it replays seamlessly when the client re-attaches.
		s.pendingBuf = append(s.pendingBuf, chunk...)
		if len(s.pendingBuf) > maxPendingPtyBytes {
			s.pendingBuf = append([]byte(nil), s.pendingBuf[len(s.pendingBuf)-maxPendingPtyBytes:]...)
		}
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	fn(wsMessage{
		Type:      "pty_data",
		SessionID: s.id,
		Data:      base64.StdEncoding.EncodeToString(chunk),
	})
}

func (s *sshSession) emitStatus(status string) {
	s.mu.Lock()
	if status == "disconnected" {
		s.closed = true
	}
	fn := s.sendFn
	s.mu.Unlock()
	if fn != nil {
		fn(wsMessage{
			Type:      "status",
			SessionID: s.id,
			Data:      map[string]any{"status": status},
		})
	}
}

func (s *sshSession) attach(connID string, fn func(wsMessage)) ([]byte, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, false
	}
	s.connID = connID
	s.sendFn = fn
	s.lastActive = time.Now()
	pending := s.pendingBuf
	s.pendingBuf = nil
	return pending, true
}

func (s *sshSession) detachIfConn(connID string) {
	s.mu.Lock()
	if s.connID == connID {
		s.sendFn = nil
		s.connID = ""
	}
	s.mu.Unlock()
}

func (s *sshSession) getSftp() (*sftp.Client, error) {
	s.sftpMu.Lock()
	defer s.sftpMu.Unlock()
	if s.sftpClient != nil {
		return s.sftpClient, nil
	}
	sc, err := sftp.NewClient(s.client)
	if err != nil {
		return nil, err
	}
	s.sftpClient = sc
	return sc, nil
}

func (s *sshSession) close() {
	s.sftpMu.Lock()
	if s.sftpClient != nil {
		_ = s.sftpClient.Close()
		s.sftpClient = nil
	}
	s.sftpMu.Unlock()
	if s.ptyStdin != nil {
		_ = s.ptyStdin.Close()
	}
	if s.ptySession != nil {
		_ = s.ptySession.Close()
	}
	if s.client != nil {
		_ = s.client.Close()
	}
}

type Gateway struct {
	srv             *api.Server
	mu              sync.RWMutex
	sessions        map[string]*sshSession
	promptsMu       sync.Mutex
	pendingPrompts  map[string]chan []string
	hostKeysMu      sync.Mutex
	pendingHostKeys map[string]chan bool
}

func NewGateway(srv *api.Server) *Gateway {
	g := &Gateway{
		srv:             srv,
		sessions:        map[string]*sshSession{},
		pendingPrompts:  map[string]chan []string{},
		pendingHostKeys: map[string]chan bool{},
	}
	go g.reaperLoop()
	return g
}

func (g *Gateway) makeHostKeyCallback(host string, port int, send func(wsMessage)) ssh.HostKeyCallback {
	return func(hostname string, remote net.Addr, key ssh.PublicKey) error {
		reqID := fmt.Sprintf("hk-%d", time.Now().UnixNano())
		ch := make(chan bool, 1)
		g.hostKeysMu.Lock()
		g.pendingHostKeys[reqID] = ch
		g.hostKeysMu.Unlock()
		defer func() {
			g.hostKeysMu.Lock()
			delete(g.pendingHostKeys, reqID)
			g.hostKeysMu.Unlock()
		}()

		send(wsMessage{
			Type: "host_key_verify",
			Data: map[string]any{
				"requestId":   reqID,
				"host":        host,
				"port":        port,
				"keyType":     key.Type(),
				"fingerprint": ssh.FingerprintSHA256(key),
			},
		})

		select {
		case trusted := <-ch:
			if !trusted {
				return errors.New("主机密钥未获信任，连接已取消")
			}
			return nil
		case <-time.After(65 * time.Second):
			return errors.New("等待主机密钥指纹确认超时")
		}
	}
}

func (g *Gateway) makeKeyboardInteractive(host, username string, send func(wsMessage)) ssh.AuthMethod {
	return ssh.KeyboardInteractive(func(user, instruction string, questions []string, echos []bool) ([]string, error) {
		if len(questions) == 0 {
			return []string{}, nil
		}
		reqID := fmt.Sprintf("ki-%d", time.Now().UnixNano())
		ch := make(chan []string, 1)
		g.promptsMu.Lock()
		g.pendingPrompts[reqID] = ch
		g.promptsMu.Unlock()
		defer func() {
			g.promptsMu.Lock()
			delete(g.pendingPrompts, reqID)
			g.promptsMu.Unlock()
		}()

		type promptItem struct {
			Prompt string `json:"prompt"`
			Echo   bool   `json:"echo"`
		}
		items := make([]promptItem, len(questions))
		for i, q := range questions {
			echo := false
			if i < len(echos) {
				echo = echos[i]
			}
			items[i] = promptItem{Prompt: q, Echo: echo}
		}

		send(wsMessage{
			Type: "auth_prompt",
			Data: map[string]any{
				"requestId":    reqID,
				"host":         host,
				"username":     username,
				"name":         "",
				"instructions": instruction,
				"prompts":      items,
			},
		})

		select {
		case ans := <-ch:
			if ans == nil {
				return nil, errors.New("已取消交互式认证")
			}
			return ans, nil
		case <-time.After(120 * time.Second):
			return nil, errors.New("交互式认证已超时")
		}
	})
}

func (g *Gateway) reaperLoop() {
	ticker := time.NewTicker(1 * time.Minute)
	defer ticker.Stop()
	for range ticker.C {
		idleMins := 30
		if v, ok, _ := g.srv.Store().GetSetting("web_idle_timeout_mins"); ok {
			if n, err := strconv.Atoi(v); n > 0 && err == nil {
				idleMins = n
			}
		}
		cutoff := time.Now().Add(-time.Duration(idleMins) * time.Minute)
		g.mu.Lock()
		for id, sess := range g.sessions {
			sess.mu.Lock()
			expired := sess.lastActive.Before(cutoff)
			sess.mu.Unlock()
			if expired {
				sess.close()
				delete(g.sessions, id)
			}
		}
		g.mu.Unlock()
	}
}

func (g *Gateway) countUserSessions(userID string) int {
	g.mu.RLock()
	defer g.mu.RUnlock()
	n := 0
	for _, s := range g.sessions {
		if s.userID == userID {
			n++
		}
	}
	return n
}

func (g *Gateway) getUserSession(userID, sessionID string) (*sshSession, error) {
	g.mu.RLock()
	defer g.mu.RUnlock()
	s, ok := g.sessions[sessionID]
	if !ok || s.userID != userID {
		return nil, errors.New("SSH 会话不存在或已断开")
	}
	s.touch()
	return s, nil
}

type wsRequest struct {
	ReqID     string          `json:"reqId"`
	Action    string          `json:"action"`
	SessionID string          `json:"sessionId,omitempty"`
	Payload   json.RawMessage `json:"payload,omitempty"`
}

type wsMessage struct {
	Type      string `json:"type"` // "response" | "pty_data" | "status"
	ReqID     string `json:"reqId,omitempty"`
	SessionID string `json:"sessionId,omitempty"`
	OK        bool   `json:"ok,omitempty"`
	Data      any    `json:"data,omitempty"`
	Error     string `json:"error,omitempty"`
}

func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	token := r.URL.Query().Get("token")
	if token == "" {
		http.Error(w, "missing token", http.StatusUnauthorized)
		return
	}
	user, err := g.srv.AuthenticateToken(token)
	if err != nil {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()

	wsConnID := uuid.NewString()
	var writeMu sync.Mutex
	send := func(msg wsMessage) {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = conn.WriteJSON(msg)
	}

	// Track sessions attached to this WebSocket connection.
	// On WebSocket disconnect (e.g. mobile browser backgrounded), DETACH instead of killing
	// the SSH session so running tasks keep executing on the server and resume seamlessly
	// when the client reconnects (reaperLoop cleans up truly abandoned sessions after idle timeout).
	var ownedMu sync.Mutex
	ownedIDs := map[string]struct{}{}
	defer func() {
		ownedMu.Lock()
		ids := make([]string, 0, len(ownedIDs))
		for id := range ownedIDs {
			ids = append(ids, id)
		}
		ownedMu.Unlock()
		g.mu.RLock()
		for _, id := range ids {
			if s, ok := g.sessions[id]; ok {
				s.detachIfConn(wsConnID)
			}
		}
		g.mu.RUnlock()
	}()

	for {
		var req wsRequest
		if err := conn.ReadJSON(&req); err != nil {
			return
		}
		go func(req wsRequest) {
			data, err := g.dispatch(user.ID, wsConnID, req, send, func(sid string) {
				ownedMu.Lock()
				ownedIDs[sid] = struct{}{}
				ownedMu.Unlock()
			})
			if err != nil {
				send(wsMessage{Type: "response", ReqID: req.ReqID, OK: false, Error: err.Error()})
			} else {
				send(wsMessage{Type: "response", ReqID: req.ReqID, OK: true, Data: data})
			}
		}(req)
	}
}

func (g *Gateway) dispatch(
	userID string,
	wsConnID string,
	req wsRequest,
	send func(wsMessage),
	onOwned func(string),
) (any, error) {
	switch req.Action {
	case "auth_prompt_response":
		var p struct {
			RequestID string   `json:"requestId"`
			Answers   []string `json:"answers"`
		}
		if err := json.Unmarshal(req.Payload, &p); err != nil {
			return nil, err
		}
		g.promptsMu.Lock()
		ch, ok := g.pendingPrompts[p.RequestID]
		if ok {
			delete(g.pendingPrompts, p.RequestID)
		}
		g.promptsMu.Unlock()
		if ok {
			ch <- p.Answers
		}
		return map[string]bool{"ok": true}, nil

	case "host_key_response":
		var p struct {
			RequestID string `json:"requestId"`
			Trusted   bool   `json:"trusted"`
		}
		if err := json.Unmarshal(req.Payload, &p); err != nil {
			return nil, err
		}
		g.hostKeysMu.Lock()
		ch, ok := g.pendingHostKeys[p.RequestID]
		if ok {
			delete(g.pendingHostKeys, p.RequestID)
		}
		g.hostKeysMu.Unlock()
		if ok {
			ch <- p.Trusted
		}
		return map[string]bool{"ok": true}, nil

	case "attach":
		sess, err := g.getUserSession(userID, req.SessionID)
		if err != nil {
			return nil, err
		}
		pending, ok := sess.attach(wsConnID, send)
		if !ok {
			return nil, errors.New("SSH 会话已结束")
		}
		onOwned(req.SessionID)
		if len(pending) > 0 {
			send(wsMessage{
				Type:      "pty_data",
				SessionID: req.SessionID,
				Data:      base64.StdEncoding.EncodeToString(pending),
			})
		}
		return map[string]bool{"attached": true}, nil

	case "connect":
		maxConns := 10
		if v, ok, _ := g.srv.Store().GetSetting("web_max_ssh_conns"); ok {
			if n, err := strconv.Atoi(v); n > 0 && err == nil {
				maxConns = n
			}
		}
		if g.countUserSessions(userID) >= maxConns {
			return nil, fmt.Errorf("已达到单用户最大并发 SSH 连接数限制 (%d)", maxConns)
		}

		var p struct {
			Host     string `json:"host"`
			Port     int    `json:"port"`
			Username string `json:"username"`
			Auth     struct {
				Type       string `json:"type"`
				Password   string `json:"password"`
				PrivateKey string `json:"privateKey"`
				Passphrase string `json:"passphrase"`
			} `json:"auth"`
			Cols             int  `json:"cols"`
			Rows             int  `json:"rows"`
			KnownHostsVerify bool `json:"knownHostsVerify"`
		}
		if err := json.Unmarshal(req.Payload, &p); err != nil {
			return nil, err
		}
		if p.Port <= 0 {
			p.Port = 22
		}
		if p.Cols <= 0 {
			p.Cols = 100
		}
		if p.Rows <= 0 {
			p.Rows = 30
		}

		kbAuth := g.makeKeyboardInteractive(p.Host, p.Username, send)
		var authMethods []ssh.AuthMethod
		switch p.Auth.Type {
		case "privateKey":
			var signer ssh.Signer
			var err error
			if p.Auth.Passphrase != "" {
				signer, err = ssh.ParsePrivateKeyWithPassphrase([]byte(p.Auth.PrivateKey), []byte(p.Auth.Passphrase))
			} else {
				signer, err = ssh.ParsePrivateKey([]byte(p.Auth.PrivateKey))
			}
			if err != nil {
				return nil, fmt.Errorf("私钥解析失败: %w", err)
			}
			authMethods = append(authMethods, ssh.PublicKeys(signer), kbAuth)
		case "agent":
			return nil, errors.New("SSH Agent 认证仅在桌面端客户端（Windows / macOS / Linux）中可用")
		case "keyboardInteractive":
			authMethods = append(authMethods, kbAuth)
		case "auto":
			if p.Auth.Password != "" {
				authMethods = append(authMethods, ssh.Password(p.Auth.Password))
			}
			authMethods = append(authMethods, kbAuth)
		default:
			authMethods = append(authMethods, ssh.Password(p.Auth.Password), kbAuth)
		}

		hostKeyCb := ssh.InsecureIgnoreHostKey()
		if p.KnownHostsVerify {
			hostKeyCb = g.makeHostKeyCallback(p.Host, p.Port, send)
		}
		clientCfg := &ssh.ClientConfig{
			User:            p.Username,
			Auth:            authMethods,
			HostKeyCallback: hostKeyCb,
			Timeout:         12 * time.Second,
		}
		cleanHost := strings.Trim(strings.TrimSpace(p.Host), "[]")
		addr := net.JoinHostPort(cleanHost, strconv.Itoa(p.Port))
		var client *ssh.Client
		if p.KnownHostsVerify {
			// Dial TCP with 12s timeout so unreachable hosts fail fast,
			// while interactive host-key / 2FA verification gets full user response window.
			rawConn, dialErr := net.DialTimeout("tcp", addr, 12*time.Second)
			if dialErr != nil {
				return nil, fmt.Errorf("SSH 连接失败: %w", dialErr)
			}
			clientCfg.Timeout = 0
			c, chans, reqs, sshErr := ssh.NewClientConn(rawConn, addr, clientCfg)
			if sshErr != nil {
				_ = rawConn.Close()
				return nil, fmt.Errorf("SSH 连接失败: %w", sshErr)
			}
			client = ssh.NewClient(c, chans, reqs)
		} else {
			var dialErr error
			client, dialErr = ssh.Dial("tcp", addr, clientCfg)
			if dialErr != nil {
				return nil, fmt.Errorf("SSH 连接失败: %w", dialErr)
			}
		}

		ptySess, err := client.NewSession()
		if err != nil {
			_ = client.Close()
			return nil, err
		}
		modes := ssh.TerminalModes{ssh.ECHO: 1, ssh.TTY_OP_ISPEED: 14400, ssh.TTY_OP_OSPEED: 14400}
		if err := ptySess.RequestPty("xterm-256color", p.Rows, p.Cols, modes); err != nil {
			_ = ptySess.Close()
			_ = client.Close()
			return nil, err
		}
		stdin, err := ptySess.StdinPipe()
		if err != nil {
			_ = ptySess.Close()
			_ = client.Close()
			return nil, err
		}
		stdout, err := ptySess.StdoutPipe()
		if err != nil {
			_ = ptySess.Close()
			_ = client.Close()
			return nil, err
		}
		if err := ptySess.Shell(); err != nil {
			_ = ptySess.Close()
			_ = client.Close()
			return nil, err
		}

		sid := uuid.NewString()
		sess := &sshSession{
			id:             sid,
			userID:         userID,
			client:         client,
			ptySession:     ptySess,
			ptyStdin:       stdin,
			metricsTracker: newMetricsTracker(),
			lastActive:     time.Now(),
			connID:         wsConnID,
			sendFn:         send,
		}
		g.mu.Lock()
		g.sessions[sid] = sess
		g.mu.Unlock()
		onOwned(sid)

		go func() {
			buf := make([]byte, 8192)
			for {
				n, err := stdout.Read(buf)
				if n > 0 {
					sess.emitPty(buf[:n])
				}
				if err != nil {
					sess.emitStatus("disconnected")
					g.mu.Lock()
					if cur, ok := g.sessions[sid]; ok && cur == sess {
						delete(g.sessions, sid)
					}
					g.mu.Unlock()
					sess.close()
					return
				}
			}
		}()

		return map[string]string{"sessionId": sid}, nil

	case "write_pty":
		sess, err := g.getUserSession(userID, req.SessionID)
		if err != nil {
			return nil, err
		}
		var p struct {
			DataB64 string `json:"dataB64"`
		}
		if err := json.Unmarshal(req.Payload, &p); err != nil {
			return nil, err
		}
		raw, err := base64.StdEncoding.DecodeString(p.DataB64)
		if err != nil {
			return nil, err
		}
		_, err = sess.ptyStdin.Write(raw)
		return map[string]bool{"ok": true}, err

	case "resize_pty":
		sess, err := g.getUserSession(userID, req.SessionID)
		if err != nil {
			return nil, err
		}
		var p struct {
			Cols             int  `json:"cols"`
			Rows             int  `json:"rows"`
			KnownHostsVerify bool `json:"knownHostsVerify"`
		}
		_ = json.Unmarshal(req.Payload, &p)
		return map[string]bool{"ok": true}, sess.ptySession.WindowChange(p.Rows, p.Cols)

	case "disconnect":
		g.mu.Lock()
		if s, ok := g.sessions[req.SessionID]; ok && s.userID == userID {
			s.close()
			delete(g.sessions, req.SessionID)
		}
		g.mu.Unlock()
		return map[string]bool{"ok": true}, nil

	case "exec":
		sess, err := g.getUserSession(userID, req.SessionID)
		if err != nil {
			return nil, err
		}
		var p struct {
			Command string `json:"command"`
		}
		if err := json.Unmarshal(req.Payload, &p); err != nil {
			return nil, err
		}
		ch, err := sess.client.NewSession()
		if err != nil {
			return nil, err
		}
		defer ch.Close()
		var outBuf, errBuf bytes.Buffer
		ch.Stdout = &outBuf
		ch.Stderr = &errBuf
		runErr := ch.Run(p.Command)
		exitCode := 0
		if runErr != nil {
			if ee, ok := runErr.(*ssh.ExitError); ok {
				exitCode = ee.ExitStatus()
			}
		}
		return map[string]any{
			"stdout":   outBuf.String(),
			"stderr":   errBuf.String(),
			"exitCode": exitCode,
			"timedOut": false,
		}, nil

	case "fetch_metrics":
		sess, err := g.getUserSession(userID, req.SessionID)
		if err != nil {
			return nil, err
		}
		ch, err := sess.client.NewSession()
		if err != nil {
			return nil, err
		}
		defer ch.Close()
		var outBuf bytes.Buffer
		ch.Stdout = &outBuf
		_ = ch.Run(metricsProbeCmd)
		sess.metricsMu.Lock()
		parsed := sess.metricsTracker.parse(outBuf.String())
		sess.metricsMu.Unlock()
		return parsed, nil

	case "sftp_realpath":
		sess, err := g.getUserSession(userID, req.SessionID)
		if err != nil {
			return nil, err
		}
		sc, err := sess.getSftp()
		if err != nil {
			return nil, err
		}
		var p struct {
			Path string `json:"path"`
		}
		_ = json.Unmarshal(req.Payload, &p)
		target := p.Path
		if target == "" || target == "~" {
			target = "."
		} else if len(target) > 2 && target[:2] == "~/" {
			if home, err := sc.RealPath("."); err == nil {
				target = path.Join(home, target[2:])
			}
		}
		real, err := sc.RealPath(target)
		return map[string]string{"path": real}, err

	case "sftp_list":
		sess, err := g.getUserSession(userID, req.SessionID)
		if err != nil {
			return nil, err
		}
		sc, err := sess.getSftp()
		if err != nil {
			return nil, err
		}
		var p struct {
			Path string `json:"path"`
		}
		_ = json.Unmarshal(req.Payload, &p)
		dir := p.Path
		if dir == "" || dir == "~" {
			if rp, err := sc.RealPath("."); err == nil {
				dir = rp
			} else {
				dir = "/"
			}
		}
		infos, err := sc.ReadDir(dir)
		if err != nil {
			return nil, err
		}
		entries := make([]map[string]any, 0, len(infos))
		for _, info := range infos {
			ft := "file"
			if info.IsDir() {
				ft = "directory"
			} else if info.Mode()&os.ModeSymlink != 0 {
				ft = "symlink"
			}
			entries = append(entries, map[string]any{
				"name":       info.Name(),
				"path":       path.Join(dir, info.Name()),
				"type":       ft,
				"size":       info.Size(),
				"permissions": uint32(info.Mode().Perm()),
				"modifiedAt": info.ModTime().UnixMilli(),
			})
		}
		return entries, nil

	case "sftp_read":
		sess, err := g.getUserSession(userID, req.SessionID)
		if err != nil {
			return nil, err
		}
		sc, err := sess.getSftp()
		if err != nil {
			return nil, err
		}
		var p struct {
			Path string `json:"path"`
		}
		_ = json.Unmarshal(req.Payload, &p)
		f, err := sc.Open(p.Path)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		b, err := io.ReadAll(io.LimitReader(f, 8*1024*1024))
		if err != nil {
			return nil, err
		}
		info, _ := f.Stat()
		perm := uint32(0o644)
		if info != nil {
			perm = uint32(info.Mode().Perm())
		}
		return map[string]any{
			"path":        p.Path,
			"text":        string(b),
			"bytesB64":    base64.StdEncoding.EncodeToString(b),
			"permissions": perm,
			"encoding":    "utf-8",
		}, nil

	case "sftp_write":
		sess, err := g.getUserSession(userID, req.SessionID)
		if err != nil {
			return nil, err
		}
		sc, err := sess.getSftp()
		if err != nil {
			return nil, err
		}
		var p struct {
			Path        string  `json:"path"`
			BytesB64    string  `json:"bytesB64"`
			Permissions *uint32 `json:"permissions"`
		}
		_ = json.Unmarshal(req.Payload, &p)
		raw, err := base64.StdEncoding.DecodeString(p.BytesB64)
		if err != nil {
			return nil, err
		}
		f, err := sc.Create(p.Path)
		if err != nil {
			return nil, err
		}
		_, wErr := f.Write(raw)
		_ = f.Close()
		if wErr != nil {
			return nil, wErr
		}
		if p.Permissions != nil {
			_ = sc.Chmod(p.Path, os.FileMode(*p.Permissions))
		}
		return map[string]bool{"ok": true}, nil

	case "sftp_mkdir":
		sess, err := g.getUserSession(userID, req.SessionID)
		if err != nil {
			return nil, err
		}
		sc, err := sess.getSftp()
		if err != nil {
			return nil, err
		}
		var p struct {
			Path string `json:"path"`
		}
		_ = json.Unmarshal(req.Payload, &p)
		return map[string]bool{"ok": true}, sc.Mkdir(p.Path)

	case "sftp_remove":
		sess, err := g.getUserSession(userID, req.SessionID)
		if err != nil {
			return nil, err
		}
		sc, err := sess.getSftp()
		if err != nil {
			return nil, err
		}
		var p struct {
			Path  string `json:"path"`
			IsDir bool   `json:"isDir"`
		}
		_ = json.Unmarshal(req.Payload, &p)
		if p.IsDir {
			return map[string]bool{"ok": true}, sc.RemoveDirectory(p.Path)
		}
		return map[string]bool{"ok": true}, sc.Remove(p.Path)

	case "sftp_rename":
		sess, err := g.getUserSession(userID, req.SessionID)
		if err != nil {
			return nil, err
		}
		sc, err := sess.getSftp()
		if err != nil {
			return nil, err
		}
		var p struct {
			OldPath string `json:"oldPath"`
			NewPath string `json:"newPath"`
		}
		_ = json.Unmarshal(req.Payload, &p)
		return map[string]bool{"ok": true}, sc.Rename(p.OldPath, p.NewPath)
	}

	return nil, fmt.Errorf("unknown action: %s", req.Action)
}
