package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"qpa/core"
	"qpa/providers"
	"qpa/routing"
	"qpa/server"
	"strconv"
	"time"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "gateway failed")
		os.Exit(1)
	}
}
func run() error {
	invalid := errors.New("invalid arguments")
	if len(os.Args) != 4 {
		return invalid
	}
	port, err := strconv.Atoi(os.Args[1])
	if err != nil || port < 0 || port > 65535 {
		return invalid
	}
	upstream, err := strconv.Atoi(os.Args[2])
	if err != nil || upstream < 1 || upstream > 65535 {
		return invalid
	}
	name := os.Getenv("QPA_PROVIDER")
	if name == "" {
		name = "offline"
	}
	router, err := routing.Parse(name, os.Getenv("QODER_MODEL_MAP"), os.Getenv("QODER_MODEL_ROUTES"))
	if err != nil {
		return err
	}
	var provider core.Provider
	switch name {
	case "offline":
		provider = providers.NewOffline(upstream)
	case "cloudAgents", "cli":
		provider, err = providers.NewAdapter(name)
		if err != nil {
			return err
		}
	default:
		return invalid
	}
	handler := &server.Server{Router: router, Provider: provider, Key: os.Getenv("PROXY_API_KEY"), Instance: core.ID("go")}
	defer handler.Provider.Dispose()
	if os.Args[3] == "on" {
		handler.Log = server.NewLog()
	}
	ln, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return err
	}
	handler.Port = ln.Addr().(*net.TCPAddr).Port
	srv := http.Server{Handler: handler, ReadTimeout: 30 * time.Second, IdleTimeout: 30 * time.Second}
	go srv.Serve(ln)
	enc := json.NewEncoder(os.Stdout)
	ready := core.Object{"instance": handler.Instance, "engine": "go", "port": handler.Port}
	if adapter, ok := provider.(*providers.Adapter); ok {
		ready["adapterPid"] = adapter.PID()
	}
	if err := enc.Encode(ready); err != nil {
		return err
	}
	input := bufio.NewScanner(os.Stdin)
	for input.Scan() {
		if input.Text() == "stop" {
			busy := !handler.StopIfIdle()
			if enc.Encode(core.Object{"busy": busy}) != nil || !busy {
				break
			}
			continue
		}
		after, err := strconv.Atoi(input.Text())
		if err != nil || after < 0 {
			break
		}
		page := core.Object{"instance": handler.Instance}
		if handler.Log != nil {
			page = handler.Log.Snapshot(after, handler.Instance)
		}
		if enc.Encode(page) != nil {
			break
		}
	}
	return srv.Shutdown(context.Background())
}
