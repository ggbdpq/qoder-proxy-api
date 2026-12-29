package qpa_test

import (
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strings"
	"testing"
)

func TestLayers(t *testing.T) {
	err := filepath.WalkDir(".", func(path string, d fs.DirEntry, err error) error {
		if err != nil || !strings.HasSuffix(path, ".go") {
			return err
		}
		f, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		for _, im := range f.Imports {
			dep := strings.Trim(im.Path.Value, "\"")
			if !strings.HasPrefix(dep, "qpa/") {
				continue
			}
			switch f.Name.Name {
			case "core":
				t.Error(path, dep)
			case "providers", "protocols", "routing":
				if dep != "qpa/core" {
					t.Error(path, dep)
				}
			case "server":
				if dep == "qpa/providers" {
					t.Error(path, dep)
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
