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
	RelayWOL(userID, targetDeviceID, macAddress string) int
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

func (s *Server) handleStreamWOL(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	var body struct {
		DeviceID string `json:"deviceId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || strings.TrimSpace(body.DeviceID) == "" {
		writeError(w, http.StatusBadRequest, "INVALID_DEVICE", "请提供目标设备 ID")
		return
	}
	dev, err := s.Store().GetStreamDevice(strings.TrimSpace(body.DeviceID))
	if err != nil || dev.UserID != u.ID {
		writeError(w, http.StatusNotFound, "NOT_FOUND", "未找到该设备或无权限唤醒")
		return
	}
	if strings.TrimSpace(dev.MacAddress) == "" {
		writeError(w, http.StatusBadRequest, "NO_MAC", "该设备尚未上报网卡 MAC 地址，请先升级并上线一次被控端")
		return
	}
	relayed := 0
	if s.streamPresence != nil {
		relayed = s.streamPresence.RelayWOL(u.ID, dev.DeviceID, dev.MacAddress)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"macAddress": dev.MacAddress,
		"relayedTo":  relayed,
	})
}
