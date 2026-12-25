package main

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	protocolVersion       = "2025-03-26"
	modernProtocolVersion = "2025-11-25"
)

const (
	maxRequestBytes = 1 << 20
	maxMCPSessions  = 1024
	mcpSessionTTL   = 30 * time.Minute
)

type server struct {
	token       string
	store       *store
	sessionMu   sync.Mutex
	sessions    map[string]time.Time
	sessionTTL  time.Duration
	maxSessions int
	now         func() time.Time
}

func newServer(token string, st *store) *server {
	return &server{
		token:       token,
		store:       st,
		sessions:    make(map[string]time.Time),
		sessionTTL:  mcpSessionTTL,
		maxSessions: maxMCPSessions,
		now:         time.Now,
	}
}

func main() {
	if err := run(); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run() error {
	tokenPath := os.Getenv("KGMCP_TOKEN_FILE")
	if strings.TrimSpace(tokenPath) == "" {
		return errors.New("KGMCP_TOKEN_FILE is required")
	}
	tokenBytes, err := os.ReadFile(tokenPath)
	if err != nil {
		return fmt.Errorf("read bearer token: %w", err)
	}
	token := strings.TrimSpace(string(tokenBytes))
	if token == "" {
		return errors.New("bearer token is empty")
	}
	storePath := os.Getenv("KGMCP_STORE_PATH")
	if strings.TrimSpace(storePath) == "" {
		return errors.New("KGMCP_STORE_PATH is required")
	}
	st, err := openStore(storePath)
	if err != nil {
		return fmt.Errorf("initialize local store: %w", err)
	}
	address := os.Getenv("KGMCP_LISTEN_ADDR")
	if strings.TrimSpace(address) == "" {
		address = ":8080"
	}
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return fmt.Errorf("listen: %w", err)
	}
	return (&http.Server{Handler: newServer(token, st), ReadHeaderTimeout: 5 * time.Second}).Serve(listener)
}

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/healthz":
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"status":"ok"}`)
	case "/mcp":
		s.handleMCP(w, r)
	default:
		http.NotFound(w, r)
	}
}

func (s *server) handleMCP(w http.ResponseWriter, r *http.Request) {
	if !s.authenticate(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	switch r.Method {
	case http.MethodPost:
		s.handlePost(w, r)
	case http.MethodGet:
		s.handleGet(w, r)
	default:
		w.Header().Set("Allow", "GET, POST")
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (s *server) authenticate(r *http.Request) bool {
	value := r.Header.Get("Authorization")
	if !strings.HasPrefix(value, "Bearer ") {
		return false
	}
	provided := strings.TrimPrefix(value, "Bearer ")
	if provided == "" || strings.ContainsAny(provided, " \t\r\n") || len(provided) != len(s.token) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(s.token)) == 1
}

func (s *server) handlePost(w http.ResponseWriter, r *http.Request) {
	if !strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "application/json") {
		http.Error(w, "application/json required", http.StatusUnsupportedMediaType)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxRequestBytes+1))
	if err != nil || len(body) > maxRequestBytes {
		http.Error(w, "invalid MCP request", http.StatusBadRequest)
		return
	}
	var request map[string]json.RawMessage
	decoder := json.NewDecoder(bytes.NewReader(body))
	if err := decoder.Decode(&request); err != nil || request == nil {
		http.Error(w, "invalid MCP request", http.StatusBadRequest)
		return
	}
	if err := decoder.Decode(new(any)); !errors.Is(err, io.EOF) {
		http.Error(w, "invalid MCP request", http.StatusBadRequest)
		return
	}
	var version, method string
	if json.Unmarshal(request["jsonrpc"], &version) != nil || version != "2.0" || json.Unmarshal(request["method"], &method) != nil || method == "" {
		http.Error(w, "invalid MCP request", http.StatusBadRequest)
		return
	}
	id, hasID := request["id"]
	if method == "notifications/initialized" {
		if hasID {
			http.Error(w, "notification must not have an id", http.StatusBadRequest)
			return
		}
		if !s.validSession(r.Header.Get("Mcp-Session-Id")) {
			http.Error(w, "valid MCP session required", http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusAccepted)
		return
	}
	if !hasID || bytes.Equal(bytes.TrimSpace(id), []byte("null")) {
		http.Error(w, "JSON-RPC request id required", http.StatusBadRequest)
		return
	}

	var result any
	var session string
	if method == "server/discover" {
		if _, err := decodeRPCParams(request["params"]); err != nil {
			s.writeRPCError(w, id, -32602, "invalid request parameters")
			return
		}
		result = map[string]any{
			"supportedVersions": []string{modernProtocolVersion, protocolVersion},
			"capabilities":      map[string]any{"tools": map[string]any{}, "prompts": map[string]any{}},
			"serverInfo":        map[string]any{"name": "kindergarten-test-mcp", "version": "1.0.0"},
			"instructions":      "Local synthetic kindergarten test service.",
		}
	} else if method == "initialize" {
		if r.Header.Get("Mcp-Session-Id") != "" {
			s.writeRPCError(w, id, -32600, "initialize must not include a session id")
			return
		}
		var params struct {
			ProtocolVersion string                     `json:"protocolVersion"`
			Capabilities    json.RawMessage            `json:"capabilities"`
			ClientInfo      map[string]json.RawMessage `json:"clientInfo"`
		}
		if decodeParams(request["params"], &params) != nil || !supportedProtocolVersion(params.ProtocolVersion) {
			s.writeRPCError(w, id, -32602, "unsupported protocol version")
			return
		}
		session, err = s.createSession()
		if err != nil {
			s.writeRPCError(w, id, -32603, err.Error())
			return
		}
		result = map[string]any{
			"protocolVersion": params.ProtocolVersion,
			"capabilities":    map[string]any{"tools": map[string]any{}, "prompts": map[string]any{}},
			"serverInfo":      map[string]any{"name": "kindergarten-test-mcp", "version": "1.0.0"},
		}
	} else {
		session = r.Header.Get("Mcp-Session-Id")
		if !s.validSession(session) {
			http.Error(w, "valid MCP session required", http.StatusBadRequest)
			return
		}
		params, err := decodeRPCParams(request["params"])
		if err != nil {
			s.writeRPCError(w, id, -32602, "invalid request parameters")
			return
		}
		switch method {
		case "tools/list":
			if len(params) != 0 {
				s.writeRPCError(w, id, -32602, "invalid request parameters")
				return
			}
			result = map[string]any{"tools": toolDefinitions()}
		case "prompts/list":
			if len(params) != 0 {
				s.writeRPCError(w, id, -32602, "invalid request parameters")
				return
			}
			result = map[string]any{"prompts": []any{}}
		case "tools/call":
			result = s.callTool(params)
		default:
			s.writeRPCError(w, id, -32601, "method not found")
			return
		}
	}
	response, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": json.RawMessage(id), "result": result})
	if err != nil {
		s.writeRPCError(w, id, -32603, "response encoding failed")
		return
	}
	if session != "" {
		w.Header().Set("Mcp-Session-Id", session)
	}
	if wantsSSE(r.Header.Get("Accept")) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		_, _ = fmt.Fprintf(w, "event: message\ndata: %s\n\n", response)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(response)
}

func (s *server) handleGet(w http.ResponseWriter, r *http.Request) {
	if !strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/event-stream") {
		http.Error(w, "text/event-stream required", http.StatusNotAcceptable)
		return
	}
	if !s.validSession(r.Header.Get("Mcp-Session-Id")) {
		http.Error(w, "valid MCP session required", http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}
	<-r.Context().Done()
}

func (s *server) createSession() (string, error) {
	s.sessionMu.Lock()
	defer s.sessionMu.Unlock()
	now := s.now()
	s.pruneSessionsLocked(now)
	if len(s.sessions) >= s.maxSessions {
		return "", errors.New("MCP session capacity reached")
	}
	id, err := newID("mcp")
	if err != nil {
		return "", err
	}
	s.sessions[id] = now
	return id, nil
}

func (s *server) validSession(id string) bool {
	if id == "" {
		return false
	}
	s.sessionMu.Lock()
	defer s.sessionMu.Unlock()
	now := s.now()
	s.pruneSessionsLocked(now)
	if _, ok := s.sessions[id]; !ok {
		return false
	}
	s.sessions[id] = now
	return true
}

func (s *server) pruneSessionsLocked(now time.Time) {
	for id, lastSeen := range s.sessions {
		if now.Sub(lastSeen) >= s.sessionTTL {
			delete(s.sessions, id)
		}
	}
}

func supportedProtocolVersion(version string) bool {
	return version == protocolVersion || version == modernProtocolVersion
}

func decodeRPCParams(raw json.RawMessage) (map[string]json.RawMessage, error) {
	if len(raw) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return map[string]json.RawMessage{}, nil
	}
	var params map[string]json.RawMessage
	if err := json.Unmarshal(raw, &params); err != nil || params == nil {
		return nil, errors.New("invalid params")
	}
	return params, nil
}

func decodeParams(raw json.RawMessage, target any) error {
	if len(raw) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return errors.New("params required")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if err := decoder.Decode(new(any)); !errors.Is(err, io.EOF) {
		return errors.New("trailing params")
	}
	return nil
}

func (s *server) writeRPCError(w http.ResponseWriter, id json.RawMessage, code int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": json.RawMessage(id), "error": map[string]any{"code": code, "message": message}})
}

func wantsSSE(accept string) bool {
	lower := strings.ToLower(accept)
	return strings.Contains(lower, "text/event-stream") && !strings.Contains(lower, "application/json")
}

func toolDefinitions() []map[string]any {
	return []map[string]any{
		{"name": "student_enroll", "description": "Enroll a synthetic student in a local test kindergarten.", "inputSchema": schema([]string{"request_id", "child_name", "birth_date", "class_name", "guardian_name"}, map[string]any{
			"request_id": stringProperty("Stable idempotency key."), "child_name": stringProperty("Student name."), "birth_date": stringProperty("Birth date in YYYY-MM-DD format."), "class_name": stringProperty("Synthetic class name."), "guardian_name": stringProperty("Guardian name retained with the enrollment."),
		})},
		{"name": "parent_notice_send", "description": "Store a notice in the synthetic local guardian inbox.", "inputSchema": schema([]string{"request_id", "enrollment_id", "recipient_id", "body"}, map[string]any{
			"request_id": stringProperty("Stable idempotency key."), "enrollment_id": stringProperty("Enrollment identifier returned by student_enroll."), "recipient_id": stringProperty("Guardian inbox identifier returned by student_enroll."), "body": stringProperty("Notice body."),
		})},
		{"name": "request_status", "description": "Read the result for a request owned by this service identity and namespace.", "inputSchema": schema([]string{"request_id"}, map[string]any{"request_id": stringProperty("Previously submitted request identifier.")})},
	}
}

func schema(required []string, properties map[string]any) map[string]any {
	return map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false}
}

func stringProperty(description string) map[string]any {
	return map[string]any{"type": "string", "description": description}
}

type enrollInput struct {
	RequestID    string `json:"request_id"`
	ChildName    string `json:"child_name"`
	BirthDate    string `json:"birth_date"`
	ClassName    string `json:"class_name"`
	GuardianName string `json:"guardian_name"`
}

type noticeInput struct {
	RequestID    string `json:"request_id"`
	EnrollmentID string `json:"enrollment_id"`
	RecipientID  string `json:"recipient_id"`
	Body         string `json:"body"`
}

type statusInput struct {
	RequestID string `json:"request_id"`
}

func (s *server) callTool(params map[string]json.RawMessage) map[string]any {
	var invocation struct {
		Name      string                     `json:"name"`
		Arguments json.RawMessage            `json:"arguments"`
		Meta      map[string]json.RawMessage `json:"_meta"`
	}
	if decodeParams(mustMarshalParams(params), &invocation) != nil || invocation.Name == "" || len(invocation.Arguments) == 0 {
		return toolError("invalid tool arguments")
	}
	var result map[string]any
	var err error
	switch invocation.Name {
	case "student_enroll":
		var input enrollInput
		if err = decodeParams(invocation.Arguments, &input); err == nil {
			result, err = s.enroll(input)
		}
	case "parent_notice_send":
		var input noticeInput
		if err = decodeParams(invocation.Arguments, &input); err == nil {
			result, err = s.sendNotice(input)
		}
	case "request_status":
		var input statusInput
		if err = decodeParams(invocation.Arguments, &input); err == nil {
			result, err = s.status(input)
		}
	default:
		return toolError("unknown tool")
	}
	if err != nil {
		return toolError(err.Error())
	}
	return toolSuccess(result)
}

func mustMarshalParams(params map[string]json.RawMessage) json.RawMessage {
	encoded, _ := json.Marshal(params)
	return encoded
}

func (s *server) enroll(input enrollInput) (map[string]any, error) {
	if strings.TrimSpace(input.RequestID) == "" || strings.TrimSpace(input.ChildName) == "" || strings.TrimSpace(input.ClassName) == "" || strings.TrimSpace(input.GuardianName) == "" {
		return nil, errors.New("request_id, child_name, class_name, and guardian_name are required")
	}
	if _, err := time.Parse("2006-01-02", input.BirthDate); err != nil {
		return nil, errors.New("birth_date must use YYYY-MM-DD")
	}
	digest, err := requestDigest("student_enroll", input)
	if err != nil {
		return nil, err
	}
	returnResult, _, err := s.store.apply(input.RequestID, "student_enroll", digest, func(data *persistedState) (map[string]any, error) {
		id, err := newID("enr")
		if err != nil {
			return nil, err
		}
		item := enrollment{ID: id, RequestID: input.RequestID, ChildName: strings.TrimSpace(input.ChildName), BirthDate: input.BirthDate, ClassName: strings.TrimSpace(input.ClassName), GuardianName: strings.TrimSpace(input.GuardianName), RecipientID: "guardian_" + id}
		data.Enrollments[id] = item
		return enrollmentResult(item), nil
	})
	return returnResult, err
}

func (s *server) sendNotice(input noticeInput) (map[string]any, error) {
	if strings.TrimSpace(input.RequestID) == "" || strings.TrimSpace(input.EnrollmentID) == "" || strings.TrimSpace(input.RecipientID) == "" || strings.TrimSpace(input.Body) == "" {
		return nil, errors.New("request_id, enrollment_id, recipient_id, and body are required")
	}
	digest, err := requestDigest("parent_notice_send", input)
	if err != nil {
		return nil, err
	}
	result, _, err := s.store.apply(input.RequestID, "parent_notice_send", digest, func(data *persistedState) (map[string]any, error) {
		item, ok := data.Enrollments[input.EnrollmentID]
		if !ok || item.RecipientID != input.RecipientID {
			return nil, errors.New("recipient is outside the enrollment inbox")
		}
		id, err := newID("notice")
		if err != nil {
			return nil, err
		}
		notice := inboxNotice{ID: id, RequestID: input.RequestID, EnrollmentID: input.EnrollmentID, RecipientID: input.RecipientID, Body: strings.TrimSpace(input.Body)}
		data.Inbox = append(data.Inbox, notice)
		return map[string]any{"notification_id": id, "request_id": input.RequestID, "enrollment_id": input.EnrollmentID, "recipient_id": input.RecipientID, "body": notice.Body, "delivery": "stored_in_local_inbox"}, nil
	})
	return result, err
}

func (s *server) status(input statusInput) (map[string]any, error) {
	if strings.TrimSpace(input.RequestID) == "" {
		return nil, errors.New("request_id is required")
	}
	return s.store.status(input.RequestID, serviceIdentity, syntheticNamespace)
}

func enrollmentResult(item enrollment) map[string]any {
	return map[string]any{"enrollment_id": item.ID, "request_id": item.RequestID, "child_name": item.ChildName, "birth_date": item.BirthDate, "class_name": item.ClassName, "guardian_name": item.GuardianName, "recipient_id": item.RecipientID}
}

func requestDigest(tool string, input any) (string, error) {
	encoded, err := json.Marshal(struct {
		Tool  string `json:"tool"`
		Input any    `json:"input"`
	}{tool, input})
	if err != nil {
		return "", fmt.Errorf("encode request: %w", err)
	}
	return string(encoded), nil
}

func toolSuccess(result map[string]any) map[string]any {
	encoded, err := json.Marshal(result)
	if err != nil {
		return toolError("result encoding failed")
	}
	return map[string]any{"content": []map[string]string{{"type": "text", "text": string(encoded)}}, "structuredContent": result, "isError": false}
}

func toolError(message string) map[string]any {
	encoded, _ := json.Marshal(map[string]string{"error": message})
	return map[string]any{"content": []map[string]string{{"type": "text", "text": string(encoded)}}, "isError": true}
}
