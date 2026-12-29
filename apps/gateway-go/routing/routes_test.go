package routing

import "testing"

func TestRouting(t *testing.T) {
	r, err := Parse("cloudAgents", `{"a":{},"b":{}}`, `{"a":{"provider":"offline"},"x":{"provider":"cloudAgents","model":" b "}}`)
	if err != nil {
		t.Fatal(err)
	}
	if _, e := r.Resolve("a"); e == nil {
		t.Fatal("unregistered")
	}
	for alias, want := range map[string]string{"b": "b", "x": "b", "other": "other"} {
		m, e := r.Resolve(alias)
		if e != nil || m.Model != want {
			t.Fatal(alias)
		}
	}
	for _, raw := range []string{`null`, `[]`, `{"x":{"provider":" "}}`, `{"x":{"provider":"x","model":null}}`, `{" ":{"provider":"a"}}`} {
		if _, err := Parse("offline", "", raw); err == nil {
			t.Fatal(raw)
		}
	}
}
