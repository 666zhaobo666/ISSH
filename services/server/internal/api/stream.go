package api

import (
	"encoding/json"
	"net/http"
	"strings"
)

// StreamPresenceProvider is implemented by internal/stream.Hub so REST APIs can
// query real-time online/offline status without circular imports.
type StreamPresenceProvider interface {
	IsDeviceOnline(deviceID string) bool
	OnlineDeviceIDs(ids []string) map[string]bool
}

type IceServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

func (s *Server) handleListStreamDevices(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	devices, err := s.Store().ListStreamDevicesByUser(u.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "DB_ERROR", "获取串流设备列表失败")
		return
	}
	if s.streamPresence != nil {
		for _, d := range devices {
			d.Online = s.streamPresence.IsDeviceOnline(d.DeviceID)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"devices": devices,
	})
}

func (s *Server) handleDeleteStreamDevice(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	deviceID := strings.TrimSpace(r.PathValue("deviceId"))
	if deviceID == "" {
		writeError(w, http.StatusBadRequest, "INVALID_DEVICE", "缺少设备 ID")
		return
	}
	if err := s.Store().DeleteStreamDevice(u.ID, deviceID); err != nil {
		writeError(w, http.StatusInternalServerError, "DB_ERROR", "删除设备失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleStreamPresence(w http.ResponseWriter, r *http.Request) {
	var body struct {
		DeviceIDs []string `json:"deviceIds"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "INVALID_JSON", "请求格式错误")
		return
	}
	statuses := map[string]bool{}
	if s.streamPresence != nil {
		statuses = s.streamPresence.OnlineDeviceIDs(body.DeviceIDs)
	}
	writeJSON(w, http.StatusOK, map[string]any{"statuses": statuses})
}

func (s *Server) handleStreamIceServers(w http.ResponseWriter, r *http.Request) {
	servers := []IceServer{}
	stunRaw := strings.TrimSpace(s.Cfg.StreamStunURLs)
	if stunRaw != "" {
		urls := []string{}
		for _, part := range strings.Split(stunRaw, ",") {
			p := strings.TrimSpace(part)
			if p != "" {
				urls = append(urls, p)
			}
		}
		if len(urls) > 0 {
			servers = append(servers, IceServer{URLs: urls})
		}
	}
	if turnURL := strings.TrimSpace(s.Cfg.StreamTurnURL); turnURL != "" {
		servers = append(servers, IceServer{
			URLs:       []string{turnURL},
			Username:   strings.TrimSpace(s.Cfg.StreamTurnUser),
			Credential: strings.TrimSpace(s.Cfg.StreamTurnPass),
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"iceServers": servers,
	})
}
