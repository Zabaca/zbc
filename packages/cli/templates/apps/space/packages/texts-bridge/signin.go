package main

import (
	"context"
	"strings"
	"time"
)

const defaultTapWait = 5 * time.Minute

// signInDeps is what sign-in runs on; the tests give it fakes.
type signInDeps struct {
	Out     *Out
	Gateway Gateway
	Store   Store
	Cookies func(ctx context.Context) (map[string]string, error)
	TapWait time.Duration
	File    string // the absolute path of the sops file the session is written to
}

// runSignIn gets the Google session cookies, pairs this program with the phone as a new
// Messages for web device, and stores the paired session. It prints in its own words and
// never prints a cookie, the session or anything in them.
func runSignIn(ctx context.Context, d signInDeps) int {
	out := d.Out
	if d.TapWait == 0 {
		d.TapWait = defaultTapWait
	}

	cookies, err := d.Cookies(ctx)
	if err != nil {
		out.Errorf("Could not get the Google sign-in: %s\n", out.Say(err))
		return 1
	}
	for _, v := range cookies {
		out.Protect(v)
	}
	out.Printf("Got the Google sign-in (%d cookies). Asking your phone to pair...\n", len(cookies))

	pairing, err := d.Gateway.StartPairing(ctx, cookies)
	if err != nil {
		out.Errorf("Could not start pairing: %s\n", out.Say(err))
		return 1
	}

	out.Printf("\nOn your phone, Google Messages is asking to confirm a new device.\n")
	out.Printf("Tap this emoji:   %s\n\n", pairing.Emoji())
	out.Printf("Waiting up to %s for the tap...\n", d.TapWait.Round(time.Second))

	tapCtx, cancel := context.WithTimeout(ctx, d.TapWait)
	defer cancel()
	session, err := pairing.Finish(tapCtx)
	if err != nil {
		pairing.Abandon(context.WithoutCancel(ctx))
		switch {
		case ctx.Err() != nil:
			out.Errorf("\nStopped before the tap. Nothing was saved.\n")
		case tapCtx.Err() != nil:
			out.Errorf("\nNo tap on the phone within %s, so pairing was given up. Nothing was saved. Run sign-in again and tap the emoji when it shows.\n", d.TapWait.Round(time.Second))
		default:
			out.Errorf("\nPairing did not finish: %s\nNothing was saved.\n", out.Say(err))
		}
		return 1
	}
	out.ProtectJSON(session)

	if err := d.Store.Set(sessionKey, session); err != nil {
		out.Errorf("\nPaired, but the session could not be stored: %s\n", out.Say(err))
		undoCtx, undoCancel := context.WithTimeout(context.WithoutCancel(ctx), 20*time.Second)
		defer undoCancel()
		if uerr := pairing.Unpair(undoCtx); uerr != nil {
			out.Errorf("It also could not remove the new device. Remove it by hand: Google Messages on the phone, profile picture, Device pairing, and delete the newest entry.\n")
		} else {
			out.Errorf("The new device was removed again, so nothing is left paired. Fix the storing problem and run sign-in again.\n")
		}
		return 1
	}

	out.Printf("Paired and stored. The session is the %s entry of %s (encrypted to your Mac); nothing was printed or left on disk.\n", sessionKey, d.File)
	if strings.Contains(d.File, "/.claude/worktrees/") {
		out.Printf("WARNING: that file is inside a worktree and is deleted with it. Commit it, or copy the entry into the main checkout's file, before the worktree goes; otherwise the paired device on the phone has no session.\n")
	}
	out.Printf("On the phone it shows under Google Messages, Device pairing, as a Messages for web device; remove it there to end it.\n")
	out.Printf("Next: probe --chat <part of a name>\n")
	return 0
}
