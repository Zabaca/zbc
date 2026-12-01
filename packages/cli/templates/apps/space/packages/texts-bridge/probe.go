package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"
)

const (
	defaultReadyWait = 45 * time.Second
	lastMessages     = 5
)

type probeDeps struct {
	Out       *Out
	Gateway   Gateway
	Store     Store
	Chat      string // part of a conversation name; "" reads no messages
	ShowText  bool
	NoSave    bool
	ReadyWait time.Duration
	Now       func() time.Time
	File      string // the absolute path of the sops file the session is read from

	RecordDir  string        // probe --record: write fixtures here ("" records nothing)
	Pause      time.Duration // between two conversations' histories while recording
	ShiftWeeks int           // fixture times are shifted back by this many weeks (0: a random 26 to 78)
}

// runProbe connects with the stored session and prints what the three unknowns need:
// how many conversations the phone lists, what the newest messages of one chat look like
// (words only with --show-text), and what keeps the session alive. It only reads.
func runProbe(ctx context.Context, d probeDeps) int {
	out := d.Out
	if d.ReadyWait == 0 {
		d.ReadyWait = defaultReadyWait
	}
	if d.Now == nil {
		d.Now = time.Now
	}
	code := 0

	before, err := d.Store.Get(sessionKey)
	if err != nil {
		out.Errorf("No stored session (%s). Run sign-in first.\n", out.Say(err))
		return 1
	}
	out.ProtectJSON(before)
	facts := sessionFacts(before)
	out.Printf("Session read from %s\n", d.File)
	out.Printf("Stored session: %d fields (%s); %d cookies (%s)\n", len(facts.Fields), strings.Join(facts.Fields, ", "), len(facts.Cookies), strings.Join(facts.Cookies, ", "))
	if !facts.Expiry.IsZero() {
		out.Printf("Token valid until %s (%s from now, lifetime %s)\n", facts.Expiry.Local().Format("2006-01-02 15:04"), roundDur(facts.Expiry.Sub(d.Now())), roundDur(facts.TTL))
	}

	sess, err := d.Gateway.Open(ctx, before)
	if err != nil {
		out.Errorf("Could not connect: %s\n", out.Say(err))
		return 1
	}
	defer sess.Close()

	ready := sess.WaitReady(ctx, d.ReadyWait)
	switch {
	case ready.Active:
		out.Printf("Connected; the phone made this browser the active one after %s.\n", roundDur(ready.Waited))
	case ready.Inactive:
		out.Printf("Connected, but the phone says another Messages for web became the active one (after %s). Reads below may fail; close Messages for web on the Mac and run probe again.\n", roundDur(ready.Waited))
	default:
		out.Printf("Connected, but: %s (waited %s). Trying anyway.\n", ready.Note, roundDur(ready.Waited))
	}

	// ---- unknown 1: what the phone lists ----
	list, err := sess.Conversations(ctx)
	if err != nil {
		out.Errorf("Conversations: %s\n", out.Say(err))
		code = 1
	}
	out.Printf("\nConversations the phone lists (inbox folder): %d, read in %d page(s)%s\n", len(list.Items), list.Pages, ifCapped(list.Capped))
	out.Printf("%s", formatCounts(countConversations(list.Items)))

	// ---- the record mode: counts by kind and fixtures, read only ----
	if d.RecordDir != "" && err == nil {
		if c := runRecord(ctx, d, sess, list); c != 0 {
			code = c
		}
	}

	// ---- unknown 2: do the words come through ----
	if d.Chat != "" {
		if c := readChat(ctx, d, sess, list.Items); c != 0 {
			code = c
		}
	} else {
		out.Printf("\nNo --chat given, so no messages were read.\n")
	}

	// ---- unknown 3: what keeps the session alive ----
	if c := reportKeepalive(d, sess, before); c != 0 {
		code = c
	}
	return code
}

func ifCapped(capped bool) string {
	if capped {
		return " (stopped at the page limit: there are more)"
	}
	return ""
}

func roundDur(d time.Duration) string {
	if d < 0 {
		return "-" + roundDur(-d)
	}
	if d >= time.Hour {
		return d.Round(time.Minute).String()
	}
	return d.Round(time.Second).String()
}

// ---- conversation counts ----

type convCounts struct {
	// [kind][0] one-to-one, [kind][1] group
	N map[string][2]int
}

func countConversations(items []ConvInfo) convCounts {
	c := convCounts{N: map[string][2]int{}}
	for _, it := range items {
		v := c.N[it.Kind]
		if it.Group {
			v[1]++
		} else {
			v[0]++
		}
		c.N[it.Kind] = v
	}
	return c
}

func formatCounts(c convCounts) string {
	var b strings.Builder
	fmt.Fprintf(&b, "  %-8s %12s %8s\n", "", "one-to-one", "group")
	for _, kind := range []string{"rcs", "sms", "unknown"} {
		v := c.N[kind]
		fmt.Fprintf(&b, "  %-8s %12d %8d\n", strings.ToUpper(kind), v[0], v[1])
	}
	return b.String()
}

// ---- one chat's newest messages ----

func pickChat(items []ConvInfo, part string) (chosen ConvInfo, matches int, ok bool) {
	part = strings.ToLower(strings.TrimSpace(part))
	for _, it := range items {
		if part != "" && strings.Contains(strings.ToLower(it.Name), part) {
			matches++
			if !ok || it.Last.After(chosen.Last) {
				chosen, ok = it, true
			}
		}
	}
	return chosen, matches, ok
}

func readChat(ctx context.Context, d probeDeps, sess Session, items []ConvInfo) int {
	out := d.Out
	chat, matches, ok := pickChat(items, d.Chat)
	if !ok {
		out.Errorf("\nNo conversation name contains that text (of %d listed). Try a shorter part of the name.\n", len(items))
		return 1
	}
	shape := "one-to-one"
	if chat.Group {
		shape = "group"
	}
	out.Printf("\nChat: %d match(es); reading the most recent (%s, %s). Its name is not printed.\n", matches, strings.ToUpper(chat.Kind), shape)
	msgs, err := sess.Messages(ctx, chat.ID, lastMessages, d.ShowText)
	if err != nil {
		out.Errorf("Messages: %s\n", out.Say(err))
		return 1
	}
	out.Printf("%s", formatMessages(msgs, d.ShowText))
	return 0
}

func formatMessages(msgs []MsgInfo, showText bool) string {
	var b strings.Builder
	fmt.Fprintf(&b, "  %-16s %-4s %-11s %-9s %6s  %s\n", "time", "way", "kind", "readable", "length", "status")
	if len(msgs) == 0 {
		b.WriteString("  (the phone returned no messages for this chat)\n")
	}
	for _, m := range msgs {
		way := "in"
		if m.Out {
			way = "out"
		}
		fmt.Fprintf(&b, "  %-16s %-4s %-11s %-9s %6d  %s\n", m.At.Local().Format("2006-01-02 15:04"), way, m.Kind, m.Readable, m.Len, m.Status)
		if showText {
			fmt.Fprintf(&b, "    text: %q\n", m.Text)
		}
	}
	return b.String()
}

// ---- the session ----

type sessionFact struct {
	Fields  []string // top-level fields present
	Cookies []string // cookie names, never values
	Expiry  time.Time
	TTL     time.Duration
}

// sessionFacts reads the shape of a stored session: field and cookie names and the token's
// expiry. It returns no value that is a secret.
func sessionFacts(raw []byte) sessionFact {
	var f sessionFact
	var top map[string]json.RawMessage
	if json.Unmarshal(raw, &top) != nil {
		return f
	}
	for k := range top {
		f.Fields = append(f.Fields, k)
	}
	sort.Strings(f.Fields)
	var cookies map[string]string
	if json.Unmarshal(top["cookies"], &cookies) == nil {
		for k := range cookies {
			f.Cookies = append(f.Cookies, k)
		}
		sort.Strings(f.Cookies)
	}
	var exp time.Time
	if json.Unmarshal(top["tachyon_expiry"], &exp) == nil {
		f.Expiry = exp
	}
	var ttl int64 // microseconds
	if json.Unmarshal(top["tachyon_ttl"], &ttl) == nil {
		f.TTL = time.Duration(ttl) * time.Microsecond
	}
	return f
}

// sessionDiff names what changed between two stored sessions: field names, and cookie
// names, never values.
func sessionDiff(before, after []byte) (changed []string) {
	var a, b map[string]json.RawMessage
	if json.Unmarshal(before, &a) != nil || json.Unmarshal(after, &b) != nil {
		return []string{"(session could not be compared)"}
	}
	keys := map[string]bool{}
	for k := range a {
		keys[k] = true
	}
	for k := range b {
		keys[k] = true
	}
	var names []string
	for k := range keys {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, k := range names {
		if bytes.Equal(a[k], b[k]) {
			continue
		}
		if k == "cookies" {
			changed = append(changed, "cookies ("+cookieChanges(a[k], b[k])+")")
			continue
		}
		changed = append(changed, k)
	}
	return changed
}

func cookieChanges(before, after json.RawMessage) string {
	var x, y map[string]string
	_ = json.Unmarshal(before, &x)
	_ = json.Unmarshal(after, &y)
	var parts []string
	for k, v := range y {
		old, had := x[k]
		switch {
		case !had:
			parts = append(parts, "new "+k)
		case old != v:
			parts = append(parts, "rotated "+k)
		}
	}
	for k := range x {
		if _, still := y[k]; !still {
			parts = append(parts, "gone "+k)
		}
	}
	sort.Strings(parts)
	return strings.Join(parts, ", ")
}

func reportKeepalive(d probeDeps, sess Session, before []byte) int {
	out := d.Out
	code := 0
	out.Printf("\nWhat keeps the session alive\n")
	events := sess.Events()
	if len(events) == 0 {
		out.Printf("  Library events this run: none\n")
	} else {
		var names []string
		for k := range events {
			names = append(names, k)
		}
		sort.Strings(names)
		var parts []string
		for _, k := range names {
			parts = append(parts, fmt.Sprintf("%s x%d", k, events[k]))
		}
		out.Printf("  Library events this run: %s\n", strings.Join(parts, "; "))
	}
	if fatal := sess.Fatal(); fatal != "" {
		out.Errorf("  Trouble: %s. The session may be dead: run sign-in again.\n", fatal)
		code = 1
	}
	after, err := sess.Current()
	if err != nil {
		out.Errorf("  Could not read the session back: %s\n", out.Say(err))
		return 1
	}
	out.ProtectJSON(after)
	changed := sessionDiff(before, after)
	af := sessionFacts(after)
	if !af.Expiry.IsZero() {
		out.Printf("  Token now valid until %s (%s from now)\n", af.Expiry.Local().Format("2006-01-02 15:04"), roundDur(af.Expiry.Sub(d.Now())))
	}
	if len(changed) == 0 {
		out.Printf("  The library changed nothing in the stored session this run.\n")
		return code
	}
	out.Printf("  The library changed these parts of the session on connect: %s\n", strings.Join(changed, "; "))
	if d.NoSave {
		out.Printf("  --no-save: the changed session was NOT stored; the stored copy may go stale.\n")
		return code
	}
	if err := d.Store.Set(sessionKey, after); err != nil {
		out.Errorf("  Could not store the refreshed session: %s\n", out.Say(err))
		return 1
	}
	out.Printf("  Stored the refreshed session (so rotated cookies are not lost).\n")
	return code
}
