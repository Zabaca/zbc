package main

import (
	"context"
	"encoding/json"
	"sync"
	"sync/atomic"
	"time"
)

// The bridge's held connection to the space, and what it decides about when to ask.
//
// The bridge holds ONE socket to its own door (door.go makes it: `<door url>/api/socket`, with the service token in Access's two headers, as every call has). The space sends it one frame when it has
// stored work for it, {"t":"nudge"}, and the bridge then makes its ordinary work request: the socket carries no work, no state and no secret, only "ask now", so a frame lost, or a socket that never opened,
// costs the bridge a late ask and never any work. This file imports no network package and nothing of the phone (boundary_test.go pins it): it is given a way to dial and speaks to what it dialed.
//
// WHEN THE BRIDGE ASKS (next):
//   - on a nudge, at once; a nudge that comes while the bridge is busy with an ask is kept and answered by its next wait (several make one);
//   - the moment a connection is made, at once (askReconnect), for whatever was stored while it was down;
//   - once a minute while the socket is up (askNet), so a nudge that never arrived is found within a minute;
//   - every few seconds while the socket is down (askPoll), which is what the bridge always did, and what an older space with no socket path (it refuses the upgrade) still gets: deploy order does not matter;
//   - the same few seconds after an answer that gave the bridge new work to do, and once after the space took an outcome of the bridge's (askMore; again), so a drain that goes a few chats at a time goes at the pace it always did.
//     An answer that only offers again what the bridge already holds is NOT followed by one: a file owed while the phone is silent would otherwise keep the old pace all night.
//
// THE LINE: a reconnect waits BackoffMin, doubling after each attempt that did not hold (a connection that held for Steady starts the count again) up to BackoffMax. A ping every Ping is answered by the
// space's object without waking it; a line that has said nothing for PongWithin after a ping is closed and made again, which is how a half-open connection is found. The space ends the socket itself an hour after it
// opened (close code 4402), and the bridge makes it again like any other drop, a second later. Every failure here is logged and retried; none reaches the rest of the bridge.

// askReason says why the bridge asks the space now. The log counts asks by it.
type askReason string

const (
	askNudge     askReason = "nudge"
	askReconnect askReason = "reconnect"
	askNet       askReason = "net"
	askPoll      askReason = "poll"
	askMore      askReason = "more"
)

// pushConn is the part of the held connection the bridge uses. Read blocks until one text frame arrives or the connection ends (an error); Close ends it and makes a blocked Read return.
type pushConn interface {
	Read() (string, error)
	Send(text string) error
	Close(code int, reason string)
}

// pushDialer opens one connection. It is given the time the attempt may take, in its context. An error says what failed, never an address or a header.
type pushDialer func(ctx context.Context) (pushConn, error)

type pushConfig struct {
	Net        time.Duration // how often the bridge asks on its own while the socket is up
	Poll       time.Duration // how often it asks while the socket is down, and after an answer that gave new work
	Ping       time.Duration
	PongWithin time.Duration
	Connect    time.Duration // how long an attempt may take before it is given up on
	BackoffMin time.Duration
	BackoffMax time.Duration
	Steady     time.Duration // how long a connection must have held to start the backoff again
}

func defaultPushConfig(poll time.Duration) pushConfig {
	return pushConfig{
		Net:        time.Minute,
		Poll:       poll,
		Ping:       30 * time.Second,
		PongWithin: 10 * time.Second,
		Connect:    15 * time.Second,
		BackoffMin: time.Second,
		BackoffMax: time.Minute,
		Steady:     10 * time.Second,
	}
}

type pusher struct {
	cfg  pushConfig
	dial pushDialer
	out  *Out

	mu          sync.Mutex
	failing     bool // the last attempt failed and the log has said so: it says so again only after a connection
	isConnected bool
	nudged      bool
	reconnected bool
	settled     bool // the space took an outcome since the last ask: it may have more to offer now
	wake        chan struct{}
}

func newPusher(cfg pushConfig, dial pushDialer, out *Out) *pusher {
	return &pusher{cfg: cfg, dial: dial, out: out, wake: make(chan struct{}, 1)}
}

func (p *pusher) isUp() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.isConnected
}

// poke wakes a wait that is in progress, and leaves a token for one that has not begun: the wait then reads the flags again.
func (p *pusher) poke() {
	select {
	case p.wake <- struct{}{}:
	default:
	}
}

// again says the space took an outcome of the bridge's (work finished and told): what it offered next may be waiting, so the next ask comes at the old pace, as if the last answer had given new work. It is how a
// drain that goes a few chats at a time keeps its pace without the bridge asking every few seconds all night.
func (p *pusher) again() {
	p.mu.Lock()
	p.settled = true
	p.mu.Unlock()
	p.poke()
}

// isNudge says whether a frame is the space's "ask now": a JSON object whose `t` is "nudge". Anything else (the pong, a frame of a later kind, text that is not JSON) is ignored.
func isNudge(frame string) bool {
	var f struct {
		T string `json:"t"`
	}
	return json.Unmarshal([]byte(frame), &f) == nil && f.T == "nudge"
}

// run holds the connection until ctx ends: it dials, holds, and dials again with the backoff above. It never returns an error.
func (p *pusher) run(ctx context.Context) {
	wait := p.cfg.BackoffMin
	for ctx.Err() == nil {
		held := p.hold(ctx)
		if ctx.Err() != nil {
			return
		}
		if held >= p.cfg.Steady {
			wait = p.cfg.BackoffMin
		}
		if !sleepCtx(ctx, wait) {
			return
		}
		wait = min(wait*2, p.cfg.BackoffMax)
	}
}

// hold makes one connection and keeps it until it ends. It answers how long the connection was open (zero when it never opened).
func (p *pusher) hold(ctx context.Context) time.Duration {
	dctx, cancel := context.WithTimeout(ctx, p.cfg.Connect)
	conn, err := p.dial(dctx)
	cancel()
	if err != nil {
		p.mu.Lock()
		first := !p.failing
		p.failing = true
		p.mu.Unlock()
		if first && ctx.Err() == nil {
			p.out.Printf("push: could not connect to the space (%s); asking every few seconds and trying again\n", p.out.Say(err))
		}
		return 0
	}
	opened := time.Now()
	var heard atomic.Int64
	heard.Store(opened.UnixNano())
	p.mu.Lock()
	p.isConnected, p.reconnected, p.failing = true, true, false
	p.mu.Unlock()
	p.out.Printf("push: connected to the space; it will say when there is work\n")
	p.poke()

	ended := make(chan struct{})
	go func() {
		defer close(ended)
		for {
			frame, err := conn.Read()
			if err != nil {
				return
			}
			heard.Store(time.Now().UnixNano())
			if isNudge(frame) {
				p.mu.Lock()
				p.nudged = true
				p.mu.Unlock()
				p.poke()
			}
		}
	}()
	finish := func() time.Duration {
		<-ended
		p.mu.Lock()
		p.isConnected = false
		p.mu.Unlock()
		p.out.Printf("push: the connection to the space is down; asking every few seconds until it is back\n")
		p.poke()
		return time.Since(opened)
	}

	ping := time.NewTimer(p.cfg.Ping)
	defer ping.Stop()
	for {
		select {
		case <-ended:
			return finish()
		case <-ctx.Done():
			conn.Close(1000, "the bridge is stopping")
			return finish()
		case <-ping.C:
		}
		sent := time.Now().UnixNano()
		if err := conn.Send("ping"); err != nil {
			conn.Close(4000, "could not ping the space")
			return finish()
		}
		check := time.NewTimer(p.cfg.PongWithin)
		select {
		case <-ended:
			check.Stop()
			return finish()
		case <-ctx.Done():
			check.Stop()
			conn.Close(1000, "the bridge is stopping")
			return finish()
		case <-check.C:
		}
		if heard.Load() < sent {
			p.out.Printf("push: the space did not answer a ping; connecting again\n")
			conn.Close(4000, "no answer to a ping")
			return finish()
		}
		ping.Reset(max(0, p.cfg.Ping-p.cfg.PongWithin))
	}
}

// next waits until the bridge should ask the space and says why. `more` says the last answer gave the bridge new work to do. It answers false when ctx ends first.
func (p *pusher) next(ctx context.Context, more bool) (askReason, bool) {
	for {
		if ctx.Err() != nil {
			return "", false
		}
		p.mu.Lock()
		switch {
		case p.nudged:
			p.nudged, p.reconnected, p.settled = false, false, false
			p.mu.Unlock()
			return askNudge, true
		case p.reconnected:
			p.reconnected, p.settled = false, false
			p.mu.Unlock()
			return askReconnect, true
		}
		reason, wait := askPoll, p.cfg.Poll
		switch {
		case more || p.settled:
			reason = askMore
		case p.isConnected:
			reason, wait = askNet, p.cfg.Net
		}
		p.mu.Unlock()
		t := time.NewTimer(wait)
		select {
		case <-t.C:
			p.mu.Lock()
			p.settled = false
			p.mu.Unlock()
			return reason, true
		case <-p.wake:
			// a nudge, a connection made or one lost: the flags are read again, and a lost one shortens the wait to the few seconds of a bridge with none
			t.Stop()
		case <-ctx.Done():
			t.Stop()
			return "", false
		}
	}
}
