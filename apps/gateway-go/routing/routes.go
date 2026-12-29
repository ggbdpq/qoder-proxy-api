package routing

import (
	"encoding/json"
	"errors"
	"fmt"
	"qpa/core"
	"strings"
)

type Member struct {
	Provider string `json:"providerId"`
	Model    string `json:"model"`
}
type Router struct {
	Default string
	Routes  map[string]Member
}

func Parse(provider, rawMap, rawRoutes string) (Router, error) {
	r := Router{Default: provider, Routes: map[string]Member{}}
	bad := errors.New("invalid model configuration")
	if provider == "cloudAgents" && strings.TrimSpace(rawMap) != "" {
		var specs map[string]json.RawMessage
		if json.Unmarshal([]byte(rawMap), &specs) != nil {
			return r, bad
		}
		for name := range specs {
			if key := strings.TrimSpace(name); key != "" {
				r.Routes[key] = Member{Provider: provider, Model: key}
			}
		}
		if len(r.Routes) == 0 {
			return r, bad
		}
	}
	if strings.TrimSpace(rawRoutes) == "" {
		return r, nil
	}
	var routes map[string]map[string]any
	if json.Unmarshal([]byte(rawRoutes), &routes) != nil || routes == nil {
		return r, bad
	}
	for alias, v := range routes {
		alias = strings.TrimSpace(alias)
		id, _ := v["provider"].(string)
		id = strings.TrimSpace(id)
		target := alias
		if value, ok := v["model"]; ok {
			target, _ = value.(string)
			target = strings.TrimSpace(target)
		}
		if alias == "" || id == "" || target == "" {
			return r, bad
		}
		r.Routes[alias] = Member{Provider: id, Model: target}
	}
	return r, nil
}
func (r Router) Resolve(alias string) (Member, *core.Failure) {
	m, ok := r.Routes[alias]
	if !ok {
		return Member{Provider: r.Default, Model: alias}, nil
	}
	if m.Provider != r.Default {
		msg := fmt.Sprintf("model \"%s\" routes to provider \"%s\", which is not registered", alias, m.Provider)
		return Member{}, &core.Failure{Code: "MODEL_NOT_FOUND", Message: msg, Status: 400}
	}
	return m, nil
}
