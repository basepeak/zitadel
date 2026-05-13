package query

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"

	"github.com/zitadel/zitadel/internal/eventstore"
	"github.com/zitadel/zitadel/internal/eventstore/repository"
	"github.com/zitadel/zitadel/internal/eventstore/repository/mock"
)

type expect func(mockRepository *mock.MockRepository)

func expectEventstore(expects ...expect) func(*testing.T) *eventstore.Eventstore {
	return func(t *testing.T) *eventstore.Eventstore {
		m := mock.NewRepo(t)
		for _, e := range expects {
			e(m)
		}
		es := eventstore.NewEventstore(
			&eventstore.Config{
				Querier: m.MockQuerier,
				Pusher:  m.MockPusher,
			},
		)
		return es
	}
}

func expectFilter(events ...eventstore.Event) expect {
	return func(m *mock.MockRepository) {
		m.ExpectFilterEvents(events...)
	}
}
func expectFilterError(err error) expect {
	return func(m *mock.MockRepository) {
		m.ExpectFilterEventsError(err)
	}
}

func eventFromEventPusher(event eventstore.Command) *repository.Event {
	data, _ := eventstore.EventData(event)
	return &repository.Event{
		InstanceID:    event.Aggregate().InstanceID,
		ID:            "",
		Seq:           0,
		CreationDate:  time.Time{},
		Typ:           event.Type(),
		Data:          data,
		EditorUser:    event.Creator(),
		Version:       event.Aggregate().Version,
		AggregateID:   event.Aggregate().ID,
		AggregateType: event.Aggregate().Type,
		ResourceOwner: sql.NullString{String: event.Aggregate().ResourceOwner, Valid: event.Aggregate().ResourceOwner != ""},
		Constraints:   event.UniqueConstraints(),
	}
}

func Test_cleanStaticQueries(t *testing.T) {
	query := `select
	foo,
	bar
from table;`
	want := "select foo, bar from table;"
	cleanStaticQueries(&query)
	assert.Equal(t, want, query)
}

// Test_triggerBatchContext_detachesCancellation verifies that the trigger
// context survives cancellation of the parent request context. This is the
// core invariant behind the fix for the registration projection race
// (issue #11912): if the request handler's ctx is canceled while another
// goroutine holds the projection's in-process lock, the trigger must not
// abort, or the subsequent read will miss the just-written event.
func Test_triggerBatchContext_detachesCancellation(t *testing.T) {
	parent, cancel := context.WithCancel(context.Background())
	triggerCtx, triggerCancel := triggerBatchContext(parent)
	defer triggerCancel()

	cancel()

	if err := parent.Err(); !errors.Is(err, context.Canceled) {
		t.Fatalf("parent context should be canceled, got: %v", err)
	}
	if err := triggerCtx.Err(); err != nil {
		t.Fatalf("trigger context must not inherit parent cancellation, got: %v", err)
	}
}

// Test_triggerBatchContext_hasDeadline guards against an unbounded wait if a
// projection is stuck while we have detached from the caller's deadline.
func Test_triggerBatchContext_hasDeadline(t *testing.T) {
	triggerCtx, cancel := triggerBatchContext(context.Background())
	defer cancel()

	deadline, ok := triggerCtx.Deadline()
	if !ok {
		t.Fatal("trigger context must have a deadline")
	}
	remaining := time.Until(deadline)
	if remaining <= 0 || remaining > triggerBatchTimeout {
		t.Fatalf("deadline must be within (0, %s], got %s", triggerBatchTimeout, remaining)
	}
}
