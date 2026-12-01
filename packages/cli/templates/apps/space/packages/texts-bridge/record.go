package main

// record.go is the probe's record mode (probe --record <folder>). It only reads. It counts
// the phone's conversations by kind and the last 30 days of messages by kind, with no
// words, and it writes fixtures for the bridge's tests: the library's own conversation and
// message objects (and a few the phone pushed live) with every word, name, number and id
// replaced by an invented one (anon.go). Nothing real is written: the fixtures are
// checked against everything real the run saw before any file is made.

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"google.golang.org/protobuf/proto"
)

const (
	recordWindow    = 30 * 24 * time.Hour
	recordMaxPages  = 6 // pages of 50 messages read per conversation inside the window
	messagesPerCase = 6
	liveKept        = 8 // of each kind
)

// recConv is one conversation with what the last 30 days held.
type recConv struct {
	Info ConvInfo
	Raw  proto.Message
	Hist History
	Err  bool
	// Older is the newest page of a conversation read without the 30-day limit, only for a
	// kind the last 30 days held none of; the counts never use it, only the fixtures.
	Older []RawMsg
}

// pool is what a fixture may take its messages from: the older page where there is one
// (it holds the window's newest messages too), else the last 30 days.
func (rc *recConv) pool() []RawMsg {
	if len(rc.Older) > 0 {
		return rc.Older
	}
	return rc.Hist.Msgs
}

const (
	extendTries = 3  // conversations of a kind tried when the window held none
	extendScan  = 60 // most recent conversations scanned for a picture or a voice note
)

// extendForFixtures reads one older page of a few conversations for each fixture kind the
// last 30 days left without a candidate, so the bridge still gets one of the kind. It
// reads only (the same list call) and reports how many conversations it read.
func extendForFixtures(ctx context.Context, d probeDeps, sess Session, convs []*recConv) int {
	read := 0
	load := func(rc *recConv) bool {
		if len(rc.Older) > 0 {
			return true
		}
		h, err := sess.History(ctx, rc.Info.ID, time.Time{}, 1)
		read++
		if d.Pause > 0 {
			time.Sleep(d.Pause)
		}
		if err != nil {
			return false
		}
		rc.Older = h.Msgs
		return len(rc.Older) > 0
	}
	recent := append([]*recConv(nil), convs...)
	sort.SliceStable(recent, func(i, j int) bool { return recent[i].Info.Last.After(recent[j].Info.Last) })
	for _, s := range caseSpecs {
		if len(s.candidates(convs)) > 0 || ctx.Err() != nil {
			continue
		}
		if s.Want == nil {
			tried := 0
			for _, rc := range recent {
				if tried >= extendTries || ctx.Err() != nil {
					break
				}
				if rc.Raw == nil || !s.Match(rc.Info) {
					continue
				}
				tried++
				if load(rc) {
					break
				}
			}
			continue
		}
		scanned := 0
		for _, rc := range recent {
			if scanned >= extendScan || ctx.Err() != nil {
				break
			}
			if rc.Raw == nil || !s.Match(rc.Info) {
				continue
			}
			scanned++
			if load(rc) && len(s.candidates([]*recConv{rc})) > 0 {
				break
			}
		}
	}
	return read
}

var whoOrder = []string{"person", "group", "short code", "named sender", "business chat", "other"}
var transportOrder = []string{"rcs", "sms", "unknown"}

func primaryMime(m string) string {
	m = strings.ToLower(m)
	if i := strings.Index(m, "/"); i > 0 {
		return m[:i]
	}
	return "none"
}

// runRecord is called by the probe with the conversation list already read.
func runRecord(ctx context.Context, d probeDeps, sess Session, list ConvList) int {
	out := d.Out
	if len(list.Raw) != len(list.Items) {
		out.Errorf("\nRecord: the phone's own conversation objects were not kept, so there is nothing to record.\n")
		return 1
	}
	since := d.Now().Add(-recordWindow)

	// ---- the last 30 days of every conversation that had a message in them ----
	convs := make([]*recConv, len(list.Items))
	active, failed, capped, pages, descending := 0, 0, 0, 0, 0
	started := time.Now()
	for i, info := range list.Items {
		rc := &recConv{Info: info, Raw: list.Raw[i]}
		convs[i] = rc
		if !info.Last.IsZero() && info.Last.Before(since) {
			continue
		}
		if ctx.Err() != nil {
			out.Errorf("\nRecord: stopped.\n")
			return 1
		}
		h, err := sess.History(ctx, info.ID, since, recordMaxPages)
		rc.Hist = h
		if err != nil {
			rc.Err = true
			failed++
		}
		active++
		pages += h.Pages
		descending += h.Descending
		if h.Capped {
			capped++
		}
		if d.Pause > 0 {
			time.Sleep(d.Pause)
		}
	}
	out.Printf("\nRecord: read the last 30 days of %d conversations in %d page(s) (%s); %d failed, %d stopped at the page limit; messages came newest first on %d of %d pages.\n",
		active, pages, roundDur(time.Since(started)), failed, capped, descending, pages)
	out.Printf("%s", formatKindCounts(convs))

	// ---- fixtures ----
	if n := extendForFixtures(ctx, d, sess, convs); n > 0 {
		out.Printf("Record: read one older page of %d more conversations for fixture kinds the last 30 days did not hold.\n", n)
	}
	files, summary, err := buildFixtures(convs, sess.Live(), d.ShiftWeeks)
	if err != nil {
		out.Errorf("\nRecord: no fixture was written: %s\n", out.Say(err))
		return 1
	}
	out.Printf("%s", summary)
	if err := writeFixtures(d.RecordDir, files); err != nil {
		out.Errorf("\nRecord: %s\n", out.Say(err))
		return 1
	}
	out.Printf("Record: wrote %d files into %s\n", len(files), d.RecordDir)
	return 0
}

// ---- the counts ----

type pair [2]int // in, out

func formatKindCounts(convs []*recConv) string {
	conv := map[string]map[string]int{}
	activeConv := map[string]map[string]int{}
	msgs := map[string]map[string]pair{}
	bump := func(m map[string]map[string]int, who, tr string) {
		if m[who] == nil {
			m[who] = map[string]int{}
		}
		m[who][tr]++
	}
	idTypes := map[string]int{}
	unread := map[string]int{}
	flags := map[string]int{}
	tollFree, system, unreadable, undecryptable := 0, 0, 0, 0
	media := map[string]int{}
	for _, rc := range convs {
		w, tr := rc.Info.Who, rc.Info.Kind
		bump(conv, w, tr)
		if rc.Info.Who != "group" && rc.Info.IDType != "" {
			idTypes[rc.Info.IDType]++
		}
		if rc.Info.TollFree {
			tollFree++
		}
		if rc.Info.Unread {
			unread[w]++
		}
		if rc.Info.SubType {
			flags[w+" subType"]++
		}
		if rc.Info.ThirdType {
			flags[w+" thirdType"]++
		}
		n := 0
		for _, m := range rc.Hist.Msgs {
			if m.Info.Kind == "system" {
				system++
				continue
			}
			n++
			if msgs[w] == nil {
				msgs[w] = map[string]pair{}
			}
			p := msgs[w][tr]
			if m.Info.Out {
				p[1]++
			} else {
				p[0]++
			}
			msgs[w][tr] = p
			if m.Info.Readable == "no" {
				unreadable++
			}
			if strings.Contains(m.Info.Status, "DECRYPT") {
				undecryptable++
			}
			for _, mt := range m.Media {
				media[primaryMime(mt)]++
			}
		}
		if n > 0 {
			bump(activeConv, w, tr)
		}
	}

	var b strings.Builder
	table := func(title string, cell func(who, tr string) string, total func(who string) string) {
		fmt.Fprintf(&b, "\n%s\n  %-14s %12s %12s %12s %12s\n", title, "", "RCS", "SMS", "unknown", "total")
		for _, w := range whoOrder {
			fmt.Fprintf(&b, "  %-14s %12s %12s %12s %12s\n", w, cell(w, "rcs"), cell(w, "sms"), cell(w, "unknown"), total(w))
		}
	}
	sumConv := func(m map[string]map[string]int) func(string) string {
		return func(w string) string {
			t := 0
			for _, n := range m[w] {
				t += n
			}
			return fmt.Sprint(t)
		}
	}
	num := func(m map[string]map[string]int) func(string, string) string {
		return func(w, tr string) string { return fmt.Sprint(m[w][tr]) }
	}
	table(fmt.Sprintf("Conversations by kind (all %d the phone lists)", len(convs)), num(conv), sumConv(conv))
	table("Conversations with a message in the last 30 days", num(activeConv), sumConv(activeConv))
	table("Messages in the last 30 days, in/out (system lines not counted)",
		func(w, tr string) string { p := msgs[w][tr]; return fmt.Sprintf("%d/%d", p[0], p[1]) },
		func(w string) string {
			t := pair{}
			for _, p := range msgs[w] {
				t[0] += p[0]
				t[1] += p[1]
			}
			return fmt.Sprintf("%d/%d", t[0], t[1])
		})
	fmt.Fprintf(&b, "\nHow a kind was told: a group is the library's group flag or more than one other participant; for one other participant, a bot identifier type is a business chat, an alphabetic or alpha-short or unknown-sender identifier is a named sender, a short identifier type or at most 8 digits with no plus sign is a short code, a phone number is a person.\n")
	fmt.Fprintf(&b, "Identifier types of the other side of one-to-one chats: %s\n", joinCounts(idTypes))
	fmt.Fprintf(&b, "Of the person chats, from a toll-free range (counted as people): %d\n", tollFree)
	fmt.Fprintf(&b, "Conversations the phone marks unread, by kind: %s\n", joinCounts(unread))
	fmt.Fprintf(&b, "The library's unexplained conversation flags, by kind: %s\n", joinCounts(flags))
	fmt.Fprintf(&b, "In the last 30 days: %d system lines; %d messages with nothing readable; %d with a decrypt-failure status\n", system, unreadable, undecryptable)
	fmt.Fprintf(&b, "Attachments in the last 30 days, by type: %s\n", joinCounts(media))
	return b.String()
}

func joinCounts(m map[string]int) string {
	if len(m) == 0 {
		return "none"
	}
	var parts []string
	for _, k := range sortedKeys(m) {
		parts = append(parts, fmt.Sprintf("%s %d", k, m[k]))
	}
	return strings.Join(parts, ", ")
}

// ---- which conversations become fixtures ----

type caseSpec struct {
	Name, Desc string
	Match      func(c ConvInfo) bool
	Want       func(m RawMsg) bool // a message the case must hold
	PreferWho  string
}

func hasMedia(prefix string) func(m RawMsg) bool {
	return func(m RawMsg) bool {
		for _, mt := range m.Media {
			if primaryMime(mt) == prefix {
				return true
			}
		}
		return false
	}
}

var caseSpecs = []caseSpec{
	{Name: "rcs-one-to-one", Desc: "a one-to-one RCS chat with a person", Match: func(c ConvInfo) bool { return c.Kind == "rcs" && c.Who == "person" }},
	{Name: "sms-one-to-one", Desc: "a one-to-one SMS chat with a person", Match: func(c ConvInfo) bool { return c.Kind == "sms" && c.Who == "person" }},
	{Name: "rcs-group", Desc: "an RCS group", Match: func(c ConvInfo) bool { return c.Kind == "rcs" && c.Who == "group" }},
	{Name: "mms-group", Desc: "an SMS/MMS group", Match: func(c ConvInfo) bool { return c.Kind == "sms" && c.Who == "group" }},
	{Name: "short-code", Desc: "a business sender that is a short code", Match: func(c ConvInfo) bool { return c.Who == "short code" }},
	{Name: "named-sender", Desc: "a business sender that is a named (alphanumeric) sender", Match: func(c ConvInfo) bool { return c.Who == "named sender" }},
	{Name: "business-chat", Desc: "a business sender that is a business chat", Match: func(c ConvInfo) bool { return c.Who == "business chat" }},
	{Name: "picture", Desc: "a chat with a picture", Match: func(c ConvInfo) bool { return true }, Want: hasMedia("image"), PreferWho: "person"},
	{Name: "voice-note", Desc: "a chat with a voice note or other audio", Match: func(c ConvInfo) bool { return true }, Want: hasMedia("audio"), PreferWho: "person"},
	{Name: "unread", Desc: "a person chat the phone marks unread", Match: func(c ConvInfo) bool { return c.Who == "person" && c.Unread }},
	{Name: "read-with-reply", Desc: "a person chat the phone marks read (one where the owner answered is preferred)", Match: func(c ConvInfo) bool { return c.Who == "person" && !c.Unread }},
}

func (s caseSpec) candidates(convs []*recConv) []*recConv {
	var out []*recConv
	for _, rc := range convs {
		if rc.Raw == nil || !s.Match(rc.Info) {
			continue
		}
		real := realMessages(rc)
		if len(real) == 0 {
			continue
		}
		if s.Want != nil {
			ok := false
			for _, m := range real {
				ok = ok || s.Want(m)
			}
			if !ok {
				continue
			}
		}
		out = append(out, rc)
	}
	return out
}

func realMessages(rc *recConv) []RawMsg {
	var out []RawMsg
	for _, m := range rc.pool() {
		if m.Info.Kind != "system" {
			out = append(out, m)
		}
	}
	return out
}

func hasBothWays(msgs []RawMsg) bool {
	in, out := false, false
	for _, m := range msgs {
		in, out = in || !m.Info.Out, out || m.Info.Out
	}
	return in && out
}

func score(rc *recConv, s caseSpec, used map[*recConv]bool) int {
	msgs := realMessages(rc)
	n := min(len(msgs), messagesPerCase)
	if hasBothWays(msgs) {
		n += 4
	}
	if s.PreferWho != "" && rc.Info.Who == s.PreferWho {
		n += 3
	}
	if used[rc] {
		n -= 5
	}
	return n
}

func pickConversation(convs []*recConv, s caseSpec, used map[*recConv]bool) *recConv {
	c := s.candidates(convs)
	if len(c) == 0 {
		return nil
	}
	sort.SliceStable(c, func(i, j int) bool {
		a, b := score(c[i], s, used), score(c[j], s, used)
		if a != b {
			return a > b
		}
		return c[i].Info.Last.After(c[j].Info.Last)
	})
	return c[0]
}

// pickMessages takes a few of a conversation's messages: the one the case wants, the
// newest each way, the newest encryption notice, then the newest of the rest. Newest first.
func pickMessages(rc *recConv, want func(RawMsg) bool) []RawMsg {
	all := append([]RawMsg(nil), rc.pool()...)
	sort.SliceStable(all, func(i, j int) bool { return all[i].Info.At.After(all[j].Info.At) })
	chosen := map[int]bool{}
	take := func(ok func(RawMsg) bool) {
		for i, m := range all {
			if !chosen[i] && ok(m) {
				chosen[i] = true
				return
			}
		}
	}
	if want != nil {
		take(want)
	}
	take(func(m RawMsg) bool { return !m.Info.Out && m.Info.Kind != "system" })
	take(func(m RawMsg) bool { return m.Info.Out && m.Info.Kind != "system" })
	take(func(m RawMsg) bool { return m.Info.Kind == "system" && strings.Contains(m.Info.Status, "ENCRYPT") })
	for i := range all {
		if len(chosen) >= messagesPerCase {
			break
		}
		if all[i].Info.Kind != "system" {
			chosen[i] = true
		}
	}
	var out []RawMsg
	for i, m := range all {
		if chosen[i] {
			out = append(out, m)
		}
	}
	return out
}

// ---- building the files ----

type fixtureFile struct {
	Path string
	Data []byte
}

type manifestMsg struct {
	Path     string   `json:"path"`
	Type     string   `json:"type"`
	FromMe   bool     `json:"fromMe"`
	Kind     string   `json:"kind"`
	Readable string   `json:"readable"`
	Status   string   `json:"status"`
	Media    []string `json:"media,omitempty"`
}

type manifestCase struct {
	Name         string        `json:"name"`
	Description  string        `json:"description"`
	Transport    string        `json:"transport"`
	Who          string        `json:"who"`
	Group        bool          `json:"group"`
	Unread       bool          `json:"unread"`
	Conversation string        `json:"conversation"`
	Type         string        `json:"type"`
	Messages     []manifestMsg `json:"messages"`
}

type manifestLive struct {
	Path  string `json:"path"`
	Type  string `json:"type"`
	Kind  string `json:"kind"`
	IsOld bool   `json:"isOld"`
}

type manifest struct {
	Note           string         `json:"note"`
	TimeShiftWeeks int            `json:"timeShiftWeeks"`
	Cases          []manifestCase `json:"cases"`
	Live           []manifestLive `json:"live"`
	NotFound       []string       `json:"notFound,omitempty"`
}

const manifestNote = "Objects the Messages library made on the phone, serialized as protobuf. Every word, name, number, id and key in them was replaced by an invented one; times are shifted back by a whole number of weeks. See README.md."

var marshalOpts = proto.MarshalOptions{Deterministic: true}

func protoName(m proto.Message) string { return string(m.ProtoReflect().Descriptor().FullName()) }

func buildFixtures(convs []*recConv, live []LiveEvent, shiftWeeks int) ([]fixtureFile, string, error) {
	// choose
	used := map[*recConv]bool{}
	type chosen struct {
		spec caseSpec
		rc   *recConv
		msgs []RawMsg
	}
	var picks []chosen
	var notFound []string
	for _, s := range caseSpecs {
		rc := pickConversation(convs, s, used)
		if rc == nil {
			notFound = append(notFound, s.Name)
			continue
		}
		used[rc] = true
		picks = append(picks, chosen{s, rc, pickMessages(rc, s.Want)})
	}
	var liveConvs, liveMsgs []LiveEvent
	for _, e := range live {
		switch {
		case e.Kind == "conversation" && len(liveConvs) < liveKept:
			liveConvs = append(liveConvs, e)
		case e.Kind == "message" && len(liveMsgs) < liveKept:
			liveMsgs = append(liveMsgs, e)
		}
	}
	liveAll := append(liveConvs, liveMsgs...)

	// what is real: every conversation the phone listed, and everything chosen
	real := newRealSet()
	for _, rc := range convs {
		if rc.Raw != nil {
			real.harvest(rc.Raw.ProtoReflect())
		}
	}
	for _, p := range picks {
		for _, m := range p.msgs {
			real.harvest(m.Proto.ProtoReflect())
		}
	}
	for _, e := range liveAll {
		real.harvest(e.Proto.ProtoReflect())
	}

	if shiftWeeks == 0 {
		n, err := rand.Int(rand.Reader, big.NewInt(53))
		if err != nil {
			return nil, "", err
		}
		shiftWeeks = 26 + int(n.Int64())
	}
	f := newFaker(real, shiftWeeks)

	var files []fixtureFile
	add := func(path string, m proto.Message) error {
		fake := f.fake(m)
		if leaks := real.leaks(fake.ProtoReflect(), protoName(fake)); len(leaks) > 0 {
			return fmt.Errorf("%s would still hold a real value in: %s", path, strings.Join(leaks, ", "))
		}
		data, err := marshalOpts.Marshal(fake)
		if err != nil {
			return err
		}
		if real.leaksInBytes(data) {
			return fmt.Errorf("%s holds a real value in its bytes", path)
		}
		files = append(files, fixtureFile{Path: path, Data: data})
		return nil
	}

	man := manifest{Note: manifestNote, TimeShiftWeeks: shiftWeeks, NotFound: notFound}
	for _, p := range picks {
		dir := "cases/" + p.spec.Name
		mc := manifestCase{
			Name: p.spec.Name, Description: p.spec.Desc, Transport: p.rc.Info.Kind, Who: p.rc.Info.Who,
			Group: p.rc.Info.Group, Unread: p.rc.Info.Unread, Conversation: dir + "/conversation.pb", Type: protoName(p.rc.Raw),
		}
		if err := add(mc.Conversation, p.rc.Raw); err != nil {
			return nil, "", err
		}
		for i, m := range p.msgs {
			path := fmt.Sprintf("%s/message-%02d.pb", dir, i+1)
			if err := add(path, m.Proto); err != nil {
				return nil, "", err
			}
			mc.Messages = append(mc.Messages, manifestMsg{Path: path, Type: protoName(m.Proto), FromMe: m.Info.Out, Kind: m.Info.Kind, Readable: m.Info.Readable, Status: m.Info.Status, Media: m.Media})
		}
		man.Cases = append(man.Cases, mc)
	}
	for i, e := range liveAll {
		path := fmt.Sprintf("live/event-%02d-%s.pb", i+1, e.Kind)
		if err := add(path, e.Proto); err != nil {
			return nil, "", err
		}
		man.Live = append(man.Live, manifestLive{Path: path, Type: protoName(e.Proto), Kind: e.Kind, IsOld: e.IsOld})
	}
	if f.err != nil {
		return nil, "", f.err
	}

	mj, err := json.MarshalIndent(man, "", "  ")
	if err != nil {
		return nil, "", err
	}
	files = append(files, fixtureFile{Path: "manifest.json", Data: append(mj, '\n')})
	files = append(files, fixtureFile{Path: "README.md", Data: []byte(readmeFor(man))})

	var s strings.Builder
	fmt.Fprintf(&s, "\nRecord: fixtures for %d cases and %d live events (times shifted back %d weeks).\n", len(man.Cases), len(man.Live), shiftWeeks)
	for _, c := range man.Cases {
		fmt.Fprintf(&s, "  %-18s %-4s %-13s %d messages\n", c.Name, strings.ToUpper(c.Transport), c.Who, len(c.Messages))
	}
	if len(notFound) > 0 {
		fmt.Fprintf(&s, "  no candidate in the last 30 days for: %s\n", strings.Join(notFound, ", "))
	}
	fmt.Fprintf(&s, "  told by shape because no rule names the field (field: count): %s\n", joinCounts(f.Fallback))
	fmt.Fprintf(&s, "  unknown fields dropped (message: count): %s\n", joinCounts(f.Unknown))
	fmt.Fprintf(&s, "  large numbers replaced (field: count): %s\n", joinCounts(f.BigInts))
	return files, s.String(), nil
}

func readmeFor(m manifest) string {
	var b strings.Builder
	b.WriteString("# Recorded fixtures\n\n")
	b.WriteString("Objects the Messages library (libgm) made on a real phone, as protobuf bytes: decode a `.pb` with the library's own type (`proto.Unmarshal`), the type name is in `manifest.json`. They are for the bridge's tests, so its mapping is proven on what the library really hands over and not on structures written by hand.\n\n")
	b.WriteString("Made by `go run . probe --record testdata/recorded` from the main checkout, with the phone. Never edit them by hand; record again.\n\n")
	b.WriteString("**Nothing real is in them.** Every word of text, every name, every phone number, sender, id, media key and address was replaced by an invented one, the same real value always by the same invented value in every file; shapes are kept (a phone number stays a phone number, a short code a short code, an alphanumeric sender alphanumeric, lengths roughly). Kinds, statuses, flags, sizes and mime types are as the phone gave them. Times are shifted back by a whole number of weeks (" + fmt.Sprint(m.TimeShiftWeeks) + "), so weekday and hour are kept; tests use their own clock. Fields the library's types do not know were dropped. `fixtures_test.go` fails if a value is not one the generator in `anon.go` makes.\n\n")
	b.WriteString("- `manifest.json`: every file, its protobuf type, and what is told of it (transport, kind of other side, group, unread; per message: from me, kind, readable, status, attachment types).\n")
	b.WriteString("- `cases/<name>/conversation.pb`: a `conversations.Conversation` as the conversation list returned it.\n")
	b.WriteString("- `cases/<name>/message-NN.pb`: a few `conversations.Message` of that chat, newest first, as the message list returned them.\n")
	b.WriteString("- `live/event-NN-<kind>.pb`: what the phone pushed on the live stream after connecting, a `conversations.Conversation` or `conversations.Message` (`isOld` in the manifest says the library marked it as replayed history).\n\n")
	b.WriteString("## Cases\n\n")
	for _, c := range m.Cases {
		fmt.Fprintf(&b, "- `%s`: %s (%s, %s%s).\n", c.Name, c.Description, strings.ToUpper(c.Transport), c.Who, map[bool]string{true: ", unread", false: ", read"}[c.Unread])
	}
	if len(m.NotFound) > 0 {
		fmt.Fprintf(&b, "\nNot recorded, nothing of the kind on the phone (the last 30 days, then one older page of its most recent conversations of that kind): %s.\n", strings.Join(m.NotFound, ", "))
	}
	b.WriteString("\nA case the last 30 days held none of was taken from one older page of the newest conversations of that kind; the probe's counts never use those.\n")
	return b.String()
}

// ---- writing ----

// writeFixtures writes the checked files into dir. It replaces an earlier recording (a
// folder holding manifest.json) and refuses any other folder that has something in it.
func writeFixtures(dir string, files []fixtureFile) error {
	if dir == "" {
		return errors.New("no folder to record into")
	}
	if entries, err := os.ReadDir(dir); err == nil && len(entries) > 0 {
		if _, err := os.Stat(filepath.Join(dir, "manifest.json")); err != nil {
			return fmt.Errorf("%s has files in it that are not an earlier recording: not touching it", dir)
		}
		for _, e := range entries {
			if err := os.RemoveAll(filepath.Join(dir, e.Name())); err != nil {
				return err
			}
		}
	}
	for _, f := range files {
		path := filepath.Join(dir, filepath.FromSlash(f.Path))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(path, f.Data, 0o644); err != nil {
			return err
		}
	}
	return nil
}
