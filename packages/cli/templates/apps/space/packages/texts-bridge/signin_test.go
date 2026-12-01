package main

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func finishWith(session []byte, err error) func(context.Context) ([]byte, error) {
	return func(context.Context) ([]byte, error) { return session, err }
}

func newSignIn(g *fakeGateway, store *memStore, t testOut) signInDeps {
	return signInDeps{
		Out: t.Out, Gateway: g, Store: store, TapWait: time.Minute,
		Cookies: func(context.Context) (map[string]string, error) { return fakeCookies(), nil },
		File:    "/repo/infra/production/secrets.yaml",
	}
}

func TestSignInStoresTheSessionAndPrintsNoSecret(t *testing.T) {
	out := newTestOut()
	store := newMemStore()
	g := &fakeGateway{pairing: &fakePairing{emoji: "X", finish: finishWith(fakeSessionJSON(), nil)}}

	if code := runSignIn(context.Background(), newSignIn(g, store, out)); code != 0 {
		t.Fatalf("exit %d: %s", code, out.all())
	}
	if string(store.values[sessionKey]) != string(fakeSessionJSON()) {
		t.Fatal("the paired session was not stored under its key")
	}
	if g.gotCookies["SID"] != fakeSID {
		t.Fatal("the cookies did not reach pairing")
	}
	if !strings.Contains(out.stdout.String(), "X") {
		t.Fatal("the emoji to tap was not shown")
	}
	if secret, leaked := containsAny(out.all(), fakeSecrets); leaked {
		t.Fatalf("sign-in printed a secret: %q\n%s", secret, out.all())
	}
}

func TestSignInHidesASecretAnErrorQuotes(t *testing.T) {
	out := newTestOut()
	g := &fakeGateway{startErr: errors.New("library said: bad cookie " + fakeSID + " and " + fakeSAPISID)}
	if code := runSignIn(context.Background(), newSignIn(g, newMemStore(), out)); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if secret, leaked := containsAny(out.all(), fakeSecrets); leaked {
		t.Fatalf("an error's quoted secret reached the terminal: %q\n%s", secret, out.all())
	}
	if !strings.Contains(out.stderr.String(), "[hidden]") {
		t.Fatalf("expected the quoted value to be hidden, got %q", out.stderr.String())
	}
}

func TestSignInHidesTheSessionInAStoreError(t *testing.T) {
	out := newTestOut()
	store := newMemStore()
	store.setErr = errors.New("write failed for " + string(fakeSessionJSON()))
	pairing := &fakePairing{emoji: "X", finish: finishWith(fakeSessionJSON(), nil)}
	g := &fakeGateway{pairing: pairing}
	if code := runSignIn(context.Background(), newSignIn(g, store, out)); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if secret, leaked := containsAny(out.all(), fakeSecrets); leaked {
		t.Fatalf("a store error leaked %q\n%s", secret, out.all())
	}
}

func TestSignInUnpairsWhenTheSessionCannotBeStored(t *testing.T) {
	out := newTestOut()
	store := newMemStore()
	store.setErr = errors.New("sops is not installed")
	pairing := &fakePairing{emoji: "X", finish: finishWith(fakeSessionJSON(), nil)}
	g := &fakeGateway{pairing: pairing}
	if code := runSignIn(context.Background(), newSignIn(g, store, out)); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if !pairing.unpaired {
		t.Fatal("a device paired with nowhere to keep it must be removed again")
	}
	if len(store.values) != 0 {
		t.Fatal("nothing should be stored")
	}
}

func TestSignInTellsAnUnstoredUnpairFailureInWords(t *testing.T) {
	out := newTestOut()
	store := newMemStore()
	store.setErr = errors.New("disk full")
	pairing := &fakePairing{emoji: "X", finish: finishWith(fakeSessionJSON(), nil), unpairErr: errors.New("no route")}
	g := &fakeGateway{pairing: pairing}
	runSignIn(context.Background(), newSignIn(g, store, out))
	if !strings.Contains(out.stderr.String(), "Remove it by hand") {
		t.Fatalf("the owner must be told to remove the device themselves: %s", out.stderr.String())
	}
}

func TestSignInGivesUpClearlyWhenNobodyTaps(t *testing.T) {
	out := newTestOut()
	store := newMemStore()
	pairing := &fakePairing{emoji: "X", finish: func(ctx context.Context) ([]byte, error) {
		<-ctx.Done()
		return nil, errors.New("pairing failed: failed to send client finish: " + ctx.Err().Error())
	}}
	g := &fakeGateway{pairing: pairing}
	deps := newSignIn(g, store, out)
	deps.TapWait = 30 * time.Millisecond
	if code := runSignIn(context.Background(), deps); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if !strings.Contains(out.stderr.String(), "No tap on the phone within") {
		t.Fatalf("the timeout was not said plainly: %s", out.stderr.String())
	}
	if !pairing.abandoned {
		t.Fatal("a pairing nobody finished must be abandoned")
	}
	if len(store.values) != 0 {
		t.Fatal("nothing should be stored")
	}
}

func TestSignInStopsWhenTheCookieStepFails(t *testing.T) {
	out := newTestOut()
	deps := newSignIn(&fakeGateway{}, newMemStore(), out)
	deps.Cookies = func(context.Context) (map[string]string, error) {
		return nil, errors.New("the sign-in did not finish within 10m0s")
	}
	if code := runSignIn(context.Background(), deps); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if !strings.Contains(out.stderr.String(), "did not finish") {
		t.Fatal(out.stderr.String())
	}
}

func TestThreeThirtyTwoIsExplainedInPlainWords(t *testing.T) {
	msg := classifyPairingText("unknown error pairing: 3/32")
	for _, want := range []string{"3/32", "too old", "beta"} {
		if !strings.Contains(msg, want) {
			t.Errorf("the 3/32 explanation should mention %q: %s", want, msg)
		}
	}
	if other := classifyPairingText("unknown error pairing: 5/7"); strings.Contains(other, "beta") {
		t.Errorf("only 3/32 means beta or old copy: %s", other)
	}
	if other := classifyPairingText("something else"); !strings.HasPrefix(other, "pairing failed:") {
		t.Errorf("%s", other)
	}
}

func TestSignInSaysWhichFileItWroteAndWarnsAboutAWorktreeCopy(t *testing.T) {
	out := newTestOut()
	g := &fakeGateway{pairing: &fakePairing{emoji: "X", finish: finishWith(fakeSessionJSON(), nil)}}
	deps := newSignIn(g, newMemStore(), out)
	runSignIn(context.Background(), deps)
	if !strings.Contains(out.stdout.String(), deps.File) || strings.Contains(out.stdout.String(), "inside a worktree") {
		t.Fatal(out.stdout.String())
	}
	out2 := newTestOut()
	deps2 := newSignIn(&fakeGateway{pairing: &fakePairing{emoji: "X", finish: finishWith(fakeSessionJSON(), nil)}}, newMemStore(), out2)
	deps2.File = "/repo/.claude/worktrees/w/infra/production/secrets.yaml"
	runSignIn(context.Background(), deps2)
	if !strings.Contains(out2.stdout.String(), "inside a worktree") {
		t.Fatal(out2.stdout.String())
	}
}
