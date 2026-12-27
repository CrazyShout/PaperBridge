// SPDX-License-Identifier: AGPL-3.0-or-later
package op

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OpenListTeam/OpenList/v4/internal/errs"
	"github.com/OpenListTeam/OpenList/v4/internal/model"
)

type pbHandoffDriver struct {
	linkLifecycleDriver
	attempts         atomic.Int32
	failure          error
	entered, release chan struct{}
}

func (d *pbHandoffDriver) Link(ctx context.Context, _ model.Obj, _ model.LinkArgs) (*model.Link, error) {
	if d.attempts.Add(1) == 1 {
		close(d.entered)
		<-d.release
		return nil, d.failure
	}
	ttl := time.Minute
	return &model.Link{URL: "https://cdn.example.invalid/a", Expiration: &ttl, PaperBridge: true}, nil
}
func TestPaperBridgeLiveWaiter(t *testing.T) {
	for _, fail := range []error{errs.PaperBridgeCanceled, errs.PermissionDenied} {
		t.Run(fail.Error(), func(t *testing.T) {
			resetLinkLifecycleState(t)
			d := &pbHandoffDriver{failure: fail, entered: make(chan struct{}), release: make(chan struct{})}
			d.MountPath = "/fixture"
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			prev := make(chan error, 1)
			live := make(chan error, 1)
			go func() { _, _, e := Link(ctx, d, "/file", model.LinkArgs{}); prev <- e }()
			<-d.entered
			go func() {
				l, _, e := Link(context.Background(), d, "/file", model.LinkArgs{})
				if l != nil {
					l.Close()
				}
				live <- e
			}()
			// A blocked leader gives the second call time to join the flight.
			time.Sleep(30 * time.Millisecond)
			cancel()
			close(d.release)
			if !errors.Is(<-prev, fail) {
				t.Fatal("leader outcome changed")
			}
			err := <-live
			if fail == errs.PaperBridgeCanceled {
				if err != nil || d.attempts.Load() != 2 {
					t.Fatal("missed live handoff")
				}
			} else if !errors.Is(err, fail) || d.attempts.Load() != 1 {
				t.Fatal("retried a refusal")
			}
		})
	}
}
