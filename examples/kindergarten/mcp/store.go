package main

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

const (
	serviceIdentity    = "kindergarten-test-service"
	syntheticNamespace = "kindergarten-test-namespace"
)

var errRequestConflict = errors.New("request_id is already owned by a different request")
var errRequestNotOwned = errors.New("request_id not found or not owned")

type enrollment struct {
	ID           string `json:"enrollment_id"`
	RequestID    string `json:"request_id"`
	ChildName    string `json:"child_name"`
	BirthDate    string `json:"birth_date"`
	ClassName    string `json:"class_name"`
	GuardianName string `json:"guardian_name"`
	RecipientID  string `json:"recipient_id"`
}

type inboxNotice struct {
	ID           string `json:"notification_id"`
	RequestID    string `json:"request_id"`
	EnrollmentID string `json:"enrollment_id"`
	RecipientID  string `json:"recipient_id"`
	Body         string `json:"body"`
}

type requestRecord struct {
	RequestID string          `json:"request_id"`
	Identity  string          `json:"identity"`
	Namespace string          `json:"namespace"`
	Tool      string          `json:"tool"`
	Digest    string          `json:"digest"`
	Result    json.RawMessage `json:"result"`
}

type flowRecord struct {
	FlowID        string                    `json:"flow_id"`
	Status        string                    `json:"status"`
	LastStage     int                       `json:"last_stage"`
	FieldsByStage map[string]map[string]any `json:"fields_by_stage"`
	EnrollmentID  string                    `json:"enrollment_id"`
}

type persistedState struct {
	Requests    map[string]requestRecord `json:"requests"`
	Enrollments map[string]enrollment    `json:"enrollments"`
	Inbox       []inboxNotice            `json:"inbox"`
	Flows       map[string]flowRecord    `json:"flows"`
}

type store struct {
	mu   sync.Mutex
	path string
	data persistedState
}

func openStore(path string) (*store, error) {
	if strings.TrimSpace(path) == "" {
		return nil, errors.New("store path is required")
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open store: %w", err)
	}
	defer file.Close()
	if err := file.Chmod(0o600); err != nil {
		return nil, fmt.Errorf("secure store permissions: %w", err)
	}
	st, err := file.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat store: %w", err)
	}
	data := persistedState{Requests: make(map[string]requestRecord), Enrollments: make(map[string]enrollment), Inbox: []inboxNotice{}, Flows: make(map[string]flowRecord)}
	if st.Size() > 0 {
		decoder := json.NewDecoder(file)
		decoder.UseNumber()
		if err := decoder.Decode(&data); err != nil {
			return nil, fmt.Errorf("decode store: %w", err)
		}
		if data.Requests == nil || data.Enrollments == nil || data.Inbox == nil {
			return nil, errors.New("store has an invalid structure")
		}
		if data.Flows == nil {
			data.Flows = make(map[string]flowRecord)
		}
	}
	s := &store{path: path, data: data}
	if st.Size() == 0 {
		if err := s.persist(data); err != nil {
			return nil, err
		}
	}
	return s, nil
}

func (s *store) apply(requestID, tool, digest string, create func(*persistedState) (map[string]any, error)) (map[string]any, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if existing, ok := s.data.Requests[requestID]; ok {
		if existing.Identity != serviceIdentity || existing.Namespace != syntheticNamespace {
			return nil, false, errRequestNotOwned
		}
		if existing.Tool != tool || existing.Digest != digest {
			return nil, false, errRequestConflict
		}
		result, err := decodeStoredResult(existing.Result)
		if err != nil {
			return nil, false, fmt.Errorf("decode stored result: %w", err)
		}
		return result, true, nil
	}

	next, err := cloneState(s.data)
	if err != nil {
		return nil, false, err
	}
	result, err := create(&next)
	if err != nil {
		return nil, false, err
	}
	resultRaw, err := json.Marshal(result)
	if err != nil {
		return nil, false, fmt.Errorf("encode request result: %w", err)
	}
	next.Requests[requestID] = requestRecord{
		RequestID: requestID,
		Identity:  serviceIdentity,
		Namespace: syntheticNamespace,
		Tool:      tool,
		Digest:    digest,
		Result:    resultRaw,
	}
	if err := s.persist(next); err != nil {
		return nil, false, err
	}
	s.data = next
	return result, false, nil
}

func (s *store) status(requestID, identity, namespace string) (map[string]any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	record, ok := s.data.Requests[requestID]
	if !ok || identity != serviceIdentity || namespace != syntheticNamespace || record.Identity != identity || record.Namespace != namespace {
		return nil, errRequestNotOwned
	}
	result, err := decodeStoredResult(record.Result)
	if err != nil {
		return nil, fmt.Errorf("decode stored result: %w", err)
	}
	return result, nil
}

func (s *store) enrollment(requestID string) (enrollment, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, item := range s.data.Enrollments {
		if item.RequestID == requestID {
			return item, true
		}
	}
	return enrollment{}, false
}

func (s *store) requestCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.data.Requests)
}

func (s *store) enrollmentCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.data.Enrollments)
}

func (s *store) inboxCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.data.Inbox)
}

func (s *store) flowCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.data.Flows)
}

func (s *store) persist(data persistedState) error {
	encoded, err := json.Marshal(data)
	if err != nil {
		return fmt.Errorf("encode store: %w", err)
	}
	dir := filepath.Dir(s.path)
	tmp, err := os.CreateTemp(dir, ".kindergarten-store-*")
	if err != nil {
		return fmt.Errorf("create store transaction: %w", err)
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("secure store transaction: %w", err)
	}
	if _, err := tmp.Write(encoded); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write store transaction: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync store transaction: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close store transaction: %w", err)
	}
	if err := os.Rename(tmpPath, s.path); err != nil {
		return fmt.Errorf("commit store transaction: %w", err)
	}
	parent, err := os.Open(dir)
	if err == nil {
		defer parent.Close()
		if err := parent.Sync(); err != nil {
			return fmt.Errorf("sync store directory: %w", err)
		}
	}
	return nil
}

// decodeStoredResult keeps stored numbers exact so replayed and looked up
// results report the same values as the original response.
func decodeStoredResult(raw json.RawMessage) (map[string]any, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var result map[string]any
	if err := decoder.Decode(&result); err != nil {
		return nil, err
	}
	return result, nil
}

func cloneState(data persistedState) (persistedState, error) {
	encoded, err := json.Marshal(data)
	if err != nil {
		return persistedState{}, fmt.Errorf("copy store state: %w", err)
	}
	var copy persistedState
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.UseNumber()
	if err := decoder.Decode(&copy); err != nil {
		return persistedState{}, fmt.Errorf("copy store state: %w", err)
	}
	return copy, nil
}

func newID(prefix string) (string, error) {
	var random [18]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "", fmt.Errorf("generate local id: %w", err)
	}
	return prefix + "_" + base64.RawURLEncoding.EncodeToString(random[:]), nil
}
