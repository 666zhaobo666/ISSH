package stream

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"issh-server/internal/api"
	"issh-server/internal/store"
)

var upgrader = websocket.Upgrader{
	ReadBufferSize:  64 * 1024,
	WriteBufferSize: 64 * 1024,
	CheckOrigin:     func(r *http.Request) bool { return true },
}

type wsClient struct {
	conn *websocket.Conn
	mu   sync.Mutex
}

func (c *wsClient) writeJSON(v any) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	_ = c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return c.conn.WriteJSON(v)
}

type hostEntry struct {
	client     *wsClient
	userID     string
	device     *store.StreamDevice
	accessHash string
}

type viewerEntry struct {
	id      string
	userID  string
	client  *wsClient
	watched map[string]struct{}
}

type sessionEntry struct {
	viewer   *viewerEntry
	deviceID string
}

// Hub manages real-time online presence and WebRTC signaling between
// controlled ISSH Stream hosts and PC/Android viewers.
type Hub struct {
	srv *api.Server

	mu       sync.RWMutex
	hosts    map[string]*hostEntry              // deviceId -> hostEntry
	viewers  map[string]map[string]*viewerEntry // userId -> viewerId -> viewerEntry
	sessions map[string]*sessionEntry           // sessionId -> sessionEntry
}

func NewHub(srv *api.Server) *Hub {
	return &Hub{
		srv:      srv,
		hosts:    make(map[string]*hostEntry),
		viewers:  make(map[string]map[string]*viewerEntry),
		sessions: make(map[string]*sessionEntry),
	}
}

// IsDeviceOnline implements api.StreamPresenceProvider.
func (h *Hub) IsDeviceOnline(deviceID string) bool {
	h.mu.RLock()
	_, ok := h.hosts[deviceID]
	h.mu.RUnlock()
	return ok
}

// OnlineDeviceIDs returns a map of online status for the requested device IDs.
func (h *Hub) OnlineDeviceIDs(ids []string) map[string]bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make(map[string]bool, len(ids))
	for _, id := range ids {
		_, ok := h.hosts[id]
		out[id] = ok
	}
	return out
}

// RelayWOL broadcasts a Wake-on-LAN request to all online hosts of the user
// so any machine on the same LAN can send the UDP Magic Packet to wake the offline target.
func (h *Hub) RelayWOL(userID, targetDeviceID, macAddress string) int {
	h.mu.RLock()
	targets := []*hostEntry{}
	for _, entry := range h.hosts {
		if entry.userID == userID && entry.device.DeviceID != targetDeviceID {
			targets = append(targets, entry)
		}
	}
	h.mu.RUnlock()
	sent := 0
	for _, host := range targets {
		if err := host.client.writeJSON(map[string]any{
			"type":       "wol",
			"deviceId":   targetDeviceID,
			"macAddress": macAddress,
		}); err == nil {
			sent++
		}
	}
	return sent
}

func hashAccessCode(code string) string {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("issh-stream-v1:" + trimmed))
	return hex.EncodeToString(sum[:])
}

func matchAccessCode(storedHash, candidate string) bool {
	if storedHash == "" {
		return false
	}
	candHash := hashAccessCode(candidate)
	if candHash == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(storedHash), []byte(candHash)) == 1
}

// ServeHTTP handles GET /ws/stream?role=host|viewer&token=<JWT>&deviceId=<optional>
func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	token := strings.TrimSpace(r.URL.Query().Get("token"))
	if token == "" {
		authz := r.Header.Get("Authorization")
		if strings.HasPrefix(authz, "Bearer ") {
			token = strings.TrimSpace(strings.TrimPrefix(authz, "Bearer "))
		}
	}
	user, err := h.srv.AuthenticateToken(token)
	if err != nil {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	role := strings.TrimSpace(r.URL.Query().Get("role"))
	if role != "host" && role != "viewer" {
		http.Error(w, "invalid role", http.StatusBadRequest)
		return
	}

	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()

	client := &wsClient{conn: conn}
	if role == "host" {
		h.handleHost(user, client, strings.TrimSpace(r.URL.Query().Get("deviceId")))
	} else {
		h.handleViewer(user, client)
	}
}

type signalMsg struct {
	Type           string          `json:"type"`
	SessionID      string          `json:"sessionId,omitempty"`
	DeviceID       string          `json:"deviceId,omitempty"`
	Name           string          `json:"name,omitempty"`
	OSType         string          `json:"osType,omitempty"`
	GPUName        string          `json:"gpuName,omitempty"`
	Width          int             `json:"width,omitempty"`
	Height         int             `json:"height,omitempty"`
	RefreshRate    int             `json:"refreshRate,omitempty"`
	MonitorCount   int             `json:"monitorCount,omitempty"`
	MacAddress     string          `json:"macAddress,omitempty"`
	LocalIPs       []string        `json:"localIps,omitempty"`
	AccessCode     string          `json:"accessCode,omitempty"`
	SDP            string          `json:"sdp,omitempty"`
	Candidate      json.RawMessage `json:"candidate,omitempty"`
	TargetFps      int             `json:"targetFps,omitempty"`
	MaxBitrateMbps int             `json:"maxBitrateMbps,omitempty"`
	Codec          string          `json:"codec,omitempty"`
	DeviceIDs      []string        `json:"deviceIds,omitempty"`
	Code           string          `json:"code,omitempty"`
	Message        string          `json:"message,omitempty"`
}

func (h *Hub) handleHost(user *store.User, client *wsClient, queryDeviceID string) {
	var registeredID string
	defer func() {
		if registeredID == "" {
			return
		}
		h.mu.Lock()
		cur, ok := h.hosts[registeredID]
		if ok && cur.client == client {
			delete(h.hosts, registeredID)
			// Clean up sessions referencing this host
			for sid, s := range h.sessions {
				if s.deviceID == registeredID {
					_ = s.viewer.client.writeJSON(map[string]any{
						"type":      "bye",
						"sessionId": sid,
						"reason":    "host_disconnected",
					})
					delete(h.sessions, sid)
				}
			}
		}
		h.mu.Unlock()
		if ok && cur.client == client {
			h.broadcastPresence(user.ID, registeredID, nil, false)
			log.Printf("[ISSH-Stream] Host offline: device=%s user=%s", registeredID, user.Email)
		}
	}()

	_ = client.conn.SetReadDeadline(time.Now().Add(45 * time.Second))
	for {
		var msg signalMsg
		if err := client.conn.ReadJSON(&msg); err != nil {
			return
		}
		_ = client.conn.SetReadDeadline(time.Now().Add(45 * time.Second))

		switch msg.Type {
		case "register":
			devID := strings.TrimSpace(msg.DeviceID)
			if devID == "" {
				devID = queryDeviceID
			}
			if devID == "" {
				_ = client.writeJSON(map[string]any{"type": "error", "code": "INVALID_DEVICE", "message": "缺少 deviceId"})
				return
			}
			name := strings.TrimSpace(msg.Name)
			if name == "" {
				name = devID
			}
			osType := strings.TrimSpace(msg.OSType)
			if osType == "" {
				osType = "windows"
			}
			accessHash := hashAccessCode(msg.AccessCode)
			now := time.Now().UnixMilli()
			dev := &store.StreamDevice{
				DeviceID:     devID,
				UserID:       user.ID,
				Name:         name,
				OSType:       osType,
				GPUName:      strings.TrimSpace(msg.GPUName),
				Width:        msg.Width,
				Height:       msg.Height,
				RefreshRate:  msg.RefreshRate,
				MonitorCount: msg.MonitorCount,
				MacAddress:   strings.TrimSpace(msg.MacAddress),
				LocalIPs:     msg.LocalIPs,
				AccessHash:   accessHash,
				HasAccess:    accessHash != "",
				Online:       true,
				LastSeenAt:   now,
				UpdatedAt:    now,
			}
			if err := h.srv.Store().UpsertStreamDevice(dev); err != nil {
				log.Printf("[ISSH-Stream] UpsertStreamDevice failed: %v", err)
			}
			// Preserve existing stored accessHash if host didn't resend a new one
			if stored, err := h.srv.Store().GetStreamDevice(devID); err == nil {
				dev.AccessHash = stored.AccessHash
				dev.HasAccess = stored.AccessHash != ""
			}

			registeredID = devID
			entry := &hostEntry{
				client:     client,
				userID:     user.ID,
				device:     dev,
				accessHash: dev.AccessHash,
			}
			h.mu.Lock()
			if old, exists := h.hosts[devID]; exists && old.client != client {
				_ = old.client.conn.Close()
			}
			h.hosts[devID] = entry
			h.mu.Unlock()

			_ = client.writeJSON(map[string]any{
				"type":     "registered",
				"deviceId": devID,
			})
			h.broadcastPresence(user.ID, devID, dev, true)
			log.Printf("[ISSH-Stream] Host online: device=%s name=%s gpu=%s (%dx%d@%dHz) user=%s",
				devID, dev.Name, dev.GPUName, dev.Width, dev.Height, dev.RefreshRate, user.Email)

		case "ping":
			if registeredID != "" {
				_ = h.srv.Store().TouchStreamDevice(registeredID, time.Now().UnixMilli())
			}
			_ = client.writeJSON(map[string]any{"type": "pong", "ts": time.Now().UnixMilli()})

		case "answer", "ice", "error", "bye":
			if msg.SessionID == "" {
				continue
			}
			h.mu.RLock()
			sess, ok := h.sessions[msg.SessionID]
			h.mu.RUnlock()
			if !ok {
				continue
			}
			_ = sess.viewer.client.writeJSON(msg)
			if msg.Type == "bye" || msg.Type == "error" {
				h.mu.Lock()
				delete(h.sessions, msg.SessionID)
				h.mu.Unlock()
			}
		}
	}
}

func (h *Hub) handleViewer(user *store.User, client *wsClient) {
	viewer := &viewerEntry{
		id:      uuid.NewString(),
		userID:  user.ID,
		client:  client,
		watched: make(map[string]struct{}),
	}

	h.mu.Lock()
	if h.viewers[user.ID] == nil {
		h.viewers[user.ID] = make(map[string]*viewerEntry)
	}
	h.viewers[user.ID][viewer.id] = viewer
	h.mu.Unlock()

	defer func() {
		h.mu.Lock()
		if m := h.viewers[user.ID]; m != nil {
			delete(m, viewer.id)
			if len(m) == 0 {
				delete(h.viewers, user.ID)
			}
		}
		for sid, s := range h.sessions {
			if s.viewer.id == viewer.id {
				if host, ok := h.hosts[s.deviceID]; ok {
					_ = host.client.writeJSON(map[string]any{
						"type":      "bye",
						"sessionId": sid,
						"reason":    "viewer_disconnected",
					})
				}
				delete(h.sessions, sid)
			}
		}
		h.mu.Unlock()
	}()

	// Send initial devices snapshot for this user
	if devices, err := h.srv.Store().ListStreamDevicesByUser(user.ID); err == nil {
		h.mu.RLock()
		for _, d := range devices {
			if live, ok := h.hosts[d.DeviceID]; ok {
				d.Online = true
				d.Width = live.device.Width
				d.Height = live.device.Height
				d.RefreshRate = live.device.RefreshRate
				d.GPUName = live.device.GPUName
			}
		}
		h.mu.RUnlock()
		_ = client.writeJSON(map[string]any{
			"type":    "devices_snapshot",
			"devices": devices,
		})
	}

	_ = client.conn.SetReadDeadline(time.Now().Add(60 * time.Second))
	for {
		var msg signalMsg
		if err := client.conn.ReadJSON(&msg); err != nil {
			return
		}
		_ = client.conn.SetReadDeadline(time.Now().Add(60 * time.Second))

		switch msg.Type {
		case "ping":
			_ = client.writeJSON(map[string]any{"type": "pong", "ts": time.Now().UnixMilli()})

		case "watch":
			h.mu.Lock()
			for _, id := range msg.DeviceIDs {
				id = strings.TrimSpace(id)
				if id != "" {
					viewer.watched[id] = struct{}{}
				}
			}
			statuses := make(map[string]bool, len(msg.DeviceIDs))
			for _, id := range msg.DeviceIDs {
				_, ok := h.hosts[id]
				statuses[id] = ok
			}
			h.mu.Unlock()
			_ = client.writeJSON(map[string]any{
				"type":     "presence_batch",
				"statuses": statuses,
			})

		case "offer":
			devID := strings.TrimSpace(msg.DeviceID)
			sid := strings.TrimSpace(msg.SessionID)
			if sid == "" {
				sid = uuid.NewString()
				msg.SessionID = sid
			}
			h.mu.RLock()
			host, online := h.hosts[devID]
			h.mu.RUnlock()
			if !online {
				_ = client.writeJSON(map[string]any{
					"type":      "error",
					"sessionId": sid,
					"code":      "OFFLINE",
					"message":   "目标设备当前离线，请确认对方已开机并开启 ISSH 串流被控端",
				})
				continue
			}
			// Authorize: same ISSH account OR matching accessCode
			authorized := host.userID == user.ID || matchAccessCode(host.accessHash, msg.AccessCode)
			if !authorized {
				_ = client.writeJSON(map[string]any{
					"type":      "error",
					"sessionId": sid,
					"code":      "UNAUTHORIZED",
					"message":   "访问密码错误或无权连接该设备",
				})
				continue
			}

			h.mu.Lock()
			h.sessions[sid] = &sessionEntry{viewer: viewer, deviceID: devID}
			h.mu.Unlock()

			// Strip accessCode before forwarding SDP offer to host
			msg.AccessCode = ""
			if err := host.client.writeJSON(msg); err != nil {
				_ = client.writeJSON(map[string]any{
					"type":      "error",
					"sessionId": sid,
					"code":      "HOST_SEND_FAILED",
					"message":   "无法向被控设备发送连接请求",
				})
			}

		case "ice":
			if msg.SessionID == "" {
				continue
			}
			h.mu.RLock()
			sess, ok := h.sessions[msg.SessionID]
			var host *hostEntry
			if ok {
				host = h.hosts[sess.deviceID]
			}
			h.mu.RUnlock()
			if host != nil {
				_ = host.client.writeJSON(msg)
			}

		case "bye":
			if msg.SessionID == "" {
				continue
			}
			h.mu.Lock()
			sess, ok := h.sessions[msg.SessionID]
			var host *hostEntry
			if ok {
				host = h.hosts[sess.deviceID]
				delete(h.sessions, msg.SessionID)
			}
			h.mu.Unlock()
			if host != nil {
				_ = host.client.writeJSON(msg)
			}
		}
	}
}

func (h *Hub) broadcastPresence(ownerUserID, deviceID string, device *store.StreamDevice, online bool) {
	payload := map[string]any{
		"type":     "presence",
		"deviceId": deviceID,
		"online":   online,
	}
	if device != nil {
		payload["device"] = device
	}

	h.mu.RLock()
	targets := []*viewerEntry{}
	if ownerViewers := h.viewers[ownerUserID]; ownerViewers != nil {
		for _, v := range ownerViewers {
			targets = append(targets, v)
		}
	}
	for uid, group := range h.viewers {
		if uid == ownerUserID {
			continue
		}
		for _, v := range group {
			if _, ok := v.watched[deviceID]; ok {
				targets = append(targets, v)
			}
		}
	}
	h.mu.RUnlock()

	for _, v := range targets {
		_ = v.client.writeJSON(payload)
	}
}
