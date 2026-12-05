package main

import (
	"context"
	"errors"
	"sort"
	"strconv"
	"strings"
	"time"
)

// The `bridge` command: what the pod runs. It reads its settings from the environment (the Secret
// and the Deployment give them), never from a sops file, which the pod does not have:
//
//	GMESSAGES_SESSION          the paired session the owner made with sign-in (a secret): the seed
//	MESSAGES_STATE_DIR         the volume of its own the library's refreshed session is kept on (default /state)
//	TEXTS_DOOR_URL             the space's texts door, https://<space host>/agent/texts
//	TEXTS_DOOR_CLIENT_ID       the door's service token (a secret)
//	TEXTS_DOOR_CLIENT_SECRET   (a secret)
//	TEXTS_ACCOUNT_ID           the bridge's own id for the paired phone, never changed (default phone-1)
//	BRIDGE_SILENCE_MS          exit when nothing was heard for this long (default 300000)
//	TEXTS_FILES                "off" leaves pictures and voice notes alone (the work request then says neither `media` nor `pictures`): a switch for a pod
//	                           that must stop copying files at once without a new image; anything else, or unset, is on
//	TEXTS_READS                "off" turns read marks off both ways without a new image: the work request no longer says `reads`, so the space offers no read mark and the bridge
//	                           marks nothing on the phone, and the phone's own read marks are no longer sent to the space; anything else, or unset, is on
//	TEXTS_PUSH                 "off" turns the held connection to the space off without a new image: the bridge then asks the space for work every few seconds as it did before (push.go);
//	                           anything else, or unset, is on (the space says when there is work, and the bridge asks on its own once a minute)
//	BRIDGE_NET_MS              with the held connection on, how often the bridge asks on its own (default 60000, at least 1000)
//
// Exit codes: 0 stopped by a signal, 1 failed or went silent (the pod starts it again), 78 Google
// or the phone ended the sign-in (the pod's wrapper holds and does not start it again).

type bridgeEnv struct {
	Seed     []byte
	StateDir string
	DoorURL  string
	DoorID   string
	DoorKey  string
	Account  string
	Silence  time.Duration
	Files    bool // pictures and voice notes (the `media` and `pictures` flags of the work request); on unless TEXTS_FILES is "off"
	Reads    bool // read marks both ways (the `reads` flag of the work request); on unless TEXTS_READS is "off"
	Push     bool // the held connection to the space (push.go); on unless TEXTS_PUSH is "off"
	Net      time.Duration
}

func readBridgeEnv(get func(string) string) (bridgeEnv, error) {
	e := bridgeEnv{
		Seed:     []byte(get("GMESSAGES_SESSION")),
		StateDir: get("MESSAGES_STATE_DIR"),
		DoorURL:  get("TEXTS_DOOR_URL"),
		DoorID:   get("TEXTS_DOOR_CLIENT_ID"),
		DoorKey:  get("TEXTS_DOOR_CLIENT_SECRET"),
		Account:  get("TEXTS_ACCOUNT_ID"),
		Silence:  defaultBridgeConfig("").Silence,
		Files:    !strings.EqualFold(strings.TrimSpace(get("TEXTS_FILES")), "off"),
		Reads:    !strings.EqualFold(strings.TrimSpace(get("TEXTS_READS")), "off"),
		Push:     !strings.EqualFold(strings.TrimSpace(get("TEXTS_PUSH")), "off"),
		Net:      defaultPushConfig(0).Net,
	}
	if e.StateDir == "" {
		e.StateDir = "/state"
	}
	if e.Account == "" {
		e.Account = "phone-1"
	}
	if !idOK(e.Account) || strings.HasPrefix(e.Account, "~") {
		return e, errors.New("TEXTS_ACCOUNT_ID must be 1 to 100 letters, digits and . _ = - (no colon)")
	}
	var missing []string
	for name, v := range map[string]string{"TEXTS_DOOR_URL": e.DoorURL, "TEXTS_DOOR_CLIENT_ID": e.DoorID, "TEXTS_DOOR_CLIENT_SECRET": e.DoorKey} {
		if v == "" {
			missing = append(missing, name)
		}
	}
	if len(missing) > 0 {
		sort.Strings(missing)
		return e, errors.New("not set: " + strings.Join(missing, ", "))
	}
	if !strings.HasPrefix(e.DoorURL, "https://") {
		return e, errors.New("TEXTS_DOOR_URL must be an https address")
	}
	if v := get("BRIDGE_SILENCE_MS"); v != "" {
		ms, err := strconv.Atoi(v)
		if err != nil || ms < 60_000 {
			return e, errors.New("BRIDGE_SILENCE_MS must be a number of at least 60000")
		}
		e.Silence = time.Duration(ms) * time.Millisecond
	}
	if v := get("BRIDGE_NET_MS"); v != "" {
		ms, err := strconv.Atoi(v)
		if err != nil || ms < 1000 {
			return e, errors.New("BRIDGE_NET_MS must be a number of at least 1000")
		}
		e.Net = time.Duration(ms) * time.Millisecond
	}
	return e, nil
}

func runBridgeCommand(ctx context.Context, p process, out *Out) int {
	env, err := readBridgeEnv(p.Getenv)
	if err != nil {
		out.Errorf("%s\n", err)
		return exitFailed
	}
	out.Protect(env.DoorID, env.DoorKey)
	out.ProtectJSON(env.Seed)
	cfg := defaultBridgeConfig(env.Account)
	cfg.Silence = env.Silence
	cfg.Media, cfg.Pictures = env.Files, env.Files
	cfg.Reads = env.Reads
	cfg.Push.Net = env.Net
	onOff := map[bool]string{true: "on", false: "off"}
	out.Printf("texts-bridge: starting (one-to-one chats and groups, read and send, pictures and voice notes %s, read marks both ways %s)\n", onOff[env.Files], onOff[env.Reads])
	door := newDoorSpace(env.DoorURL, env.DoorID, env.DoorKey).forAccount(env.Account)
	deps := bridgeDeps{
		Out:     out,
		Gateway: gmGateway{},
		Space:   door,
		Store:   volumeStore{Dir: env.StateDir},
		Seed:    env.Seed,
		Cfg:     cfg,
	}
	if env.Push {
		deps.Push = door.dialPush
	} else {
		out.Printf("texts-bridge: the held connection to the space is off (TEXTS_PUSH=off); asking it for work every %s\n", cfg.WorkEvery)
	}
	return runBridge(ctx, deps)
}
