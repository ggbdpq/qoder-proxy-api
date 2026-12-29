package core

import (
	"context"
	"crypto/rand"
	"encoding/hex"
)

type Object = map[string]any
type Message struct {
	Role       string   `json:"role"`
	Content    string   `json:"content"`
	ToolCalls  []Object `json:"toolCalls,omitempty"`
	ToolCallID string   `json:"toolCallId,omitempty"`
}
type Request struct {
	ID          string    `json:"-"`
	Session     string    `json:"-"`
	Model       string    `json:"model"`
	System      string    `json:"system,omitempty"`
	Messages    []Message `json:"messages"`
	Metadata    Object    `json:"metadata,omitempty"`
	Reasoning   string    `json:"reasoningEffort,omitempty"`
	Thinking    bool      `json:"thinkingRequested,omitempty"`
	Tools       []Object  `json:"tools,omitempty"`
	ToolChoice  any       `json:"toolChoice,omitempty"`
	MaxTokens   *float64  `json:"maxTokens,omitempty"`
	Temperature *float64  `json:"temperature,omitempty"`
}
type Event struct {
	Type, Text, ID, Name, JSON, StopReason, Code string
	Index                                        int
	InputTokens, OutputTokens                    *int
}
type Failure struct {
	Code, Message string
	Status        int
}

func (f *Failure) Error() string  { return f.Message }
func Invalid(msg string) *Failure { return &Failure{Code: "HTTP_400", Message: msg, Status: 400} }
func Protocol(msg string) *Failure {
	return &Failure{Code: "PROVIDER_PROTOCOL_ERROR", Message: msg, Status: 500}
}
func ID(prefix string) string {
	var b [12]byte
	rand.Read(b[:])
	return prefix + "_" + hex.EncodeToString(b[:])
}

type Capabilities struct{ Tools, Thinking bool }

type Provider interface {
	Capabilities() Capabilities
	ListModels() []string
	Stream(context.Context, Request, func(Event) error) error
	Dispose() error
}
