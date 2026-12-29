// @ts-nocheck
import React, { useEffect } from 'react';
import ReactDOM from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { SocketProvider, useSocket } from './SocketContext';
import { useAuth } from './AuthContext';
import io from 'socket.io-client';
import { ATTENTION_CHANGED, notifyAttentionChanged } from '../v2/hooks/useV2PodAttention';

jest.mock('socket.io-client');
jest.mock('./AuthContext', () => ({ useAuth: jest.fn() }));
jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));

let container;
let root;
let socketHandlers;

const RoomConsumer = ({ podId = '42' }) => {
  const { joinPod, leavePod } = useSocket();
  useEffect(() => {
    joinPod(podId);
    return () => leavePod(podId);
  }, [podId, joinPod, leavePod]);
  return null;
};

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = ReactDOM.createRoot(container);
  const emit = jest.fn();
  socketHandlers = {};
  const on = jest.fn((event, cb) => {
    socketHandlers[event] = cb;
    if (event === 'connect') cb();
  });
  const disconnect = jest.fn();
  io.mockReturnValue({ emit, on, disconnect, connected: true });
  useAuth.mockReturnValue({ token: 't', currentUser: { _id: 'u1' } });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  container = null;
});

test('joinPod emits its event, and messages are not sent over the socket', () => {
  let value;
  const Test = () => { value = useSocket(); return null; };
  act(() => {
    root.render(<SocketProvider><Test /></SocketProvider>);
  });

  act(() => { value.joinPod('42'); });
  expect(io.mock.results[io.mock.results.length - 1].value.emit).toHaveBeenCalledWith('joinPod', '42');

  // Messages post over HTTP (useV2PodDetail); the socket write path is gone.
  expect(value).not.toHaveProperty('sendMessage');
});

test('keeps a shared pod room until its last mounted consumer leaves', () => {
  const Rooms = ({ first, second }) => (
    <SocketProvider>
      {first && <RoomConsumer />}
      {second && <RoomConsumer />}
    </SocketProvider>
  );
  act(() => {
    root.render(<Rooms first second={false} />);
  });
  const socket = io.mock.results[io.mock.results.length - 1].value;
  expect(socket.emit).toHaveBeenCalledWith('joinPod', '42');

  expect(socket.emit).toHaveBeenCalledTimes(1);
  act(() => { root.render(<Rooms first second />); });
  expect(socket.emit).toHaveBeenCalledTimes(1);

  act(() => { root.render(<Rooms first second={false} />); });
  expect(socket.emit).not.toHaveBeenCalledWith('leavePod', '42');
  act(() => { root.render(<Rooms first={false} second={false} />); });
  expect(socket.emit).toHaveBeenCalledWith('leavePod', '42');
});

test('re-joins rooms after a socket reconnect', () => {
  act(() => {
    root.render(<SocketProvider><RoomConsumer /></SocketProvider>);
  });
  const socket = io.mock.results[io.mock.results.length - 1].value;
  expect(socket.emit).toHaveBeenCalledWith('joinPod', '42');

  // Keep both callbacks in one React batch: if reconnect happens before a
  // connected=false render, the provider's connect handler itself must restore
  // the room rather than relying on the consumer effect to re-run.
  act(() => {
    socketHandlers.disconnect('transport close');
    socketHandlers.connect();
  });
  expect(socket.emit.mock.calls.filter(([event, podId]) => event === 'joinPod' && podId === '42')).toHaveLength(2);
});

describe('the live "needs you" event', () => {
  let reads;
  const onChanged = () => { reads += 1; };

  beforeEach(() => {
    jest.useFakeTimers();
    reads = 0;
    window.addEventListener(ATTENTION_CHANGED, onChanged);
    act(() => { root.render(<SocketProvider><div /></SocketProvider>); });
  });
  afterEach(() => {
    window.removeEventListener(ATTENTION_CHANGED, onChanged);
    jest.useRealTimers();
  });

  test('asks the page to read again, once for a burst', () => {
    act(() => { jest.advanceTimersByTime(1000); });
    // The page has just read on load, so the first connect adds nothing.
    expect(reads).toBe(0);
    act(() => {
      for (let i = 0; i < 20; i += 1) socketHandlers.attentionChanged();
      jest.advanceTimersByTime(1000);
    });
    expect(reads).toBe(1);
  });

  test('keeps a steady stream to one read per ten seconds, and never drops the last', () => {
    act(() => {
      for (let i = 0; i < 60; i += 1) {
        socketHandlers.attentionChanged();
        jest.advanceTimersByTime(500);
      }
    });
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(reads).toBeLessThanOrEqual(4);
    const before = reads;
    act(() => { jest.advanceTimersByTime(10000); });
    expect(reads).toBe(before + 1);
    act(() => { jest.advanceTimersByTime(60000); });
    expect(reads).toBe(before + 1);
  });

  test('reads again after a reconnect, when events may have been missed', () => {
    act(() => {
      socketHandlers.disconnect('transport close');
      socketHandlers.connect();
      jest.advanceTimersByTime(1000);
    });
    expect(reads).toBe(1);
  });

  test('a pending read does not outlive the connection', () => {
    act(() => { socketHandlers.attentionChanged(); });
    act(() => { root.render(<div />); });
    act(() => { jest.advanceTimersByTime(20000); });
    expect(reads).toBe(0);
  });

  test("the page's own read stands in for the live one that was waiting", () => {
    act(() => {
      socketHandlers.attentionChanged();
      jest.advanceTimersByTime(1000);
      socketHandlers.attentionChanged();
    });
    expect(reads).toBe(1);
    // The person closes an item: that read already shows the waiting change.
    act(() => { notifyAttentionChanged(); });
    expect(reads).toBe(2);
    act(() => { jest.advanceTimersByTime(60000); });
    expect(reads).toBe(2);
  });

  test("a person's clicks and their own events come to about one read a click", () => {
    act(() => {
      for (let i = 0; i < 8; i += 1) {
        notifyAttentionChanged();
        jest.advanceTimersByTime(1000);
        socketHandlers.attentionChanged();
        jest.advanceTimersByTime(6000);
      }
    });
    expect(reads).toBe(8);
    // The last click's event came after its read, so it's still answered.
    act(() => { jest.advanceTimersByTime(60000); });
    expect(reads).toBe(9);
  });

  test('coming back to the window counts as a read, because the page reads then', () => {
    act(() => {
      socketHandlers.attentionChanged();
      window.dispatchEvent(new Event('focus'));
      jest.advanceTimersByTime(60000);
    });
    expect(reads).toBe(0);
  });

  describe('in a hidden tab', () => {
    let visibility;
    const show = (state) => {
      visibility.mockReturnValue(state);
      document.dispatchEvent(new Event('visibilitychange'));
    };
    beforeEach(() => { visibility = jest.spyOn(document, 'visibilityState', 'get'); });
    afterEach(() => { visibility.mockRestore(); });

    test('waits, and reads once when the tab is shown', () => {
      act(() => {
        show('hidden');
        for (let i = 0; i < 5; i += 1) {
          socketHandlers.attentionChanged();
          jest.advanceTimersByTime(20000);
        }
      });
      expect(reads).toBe(0);
      act(() => { show('visible'); jest.advanceTimersByTime(60000); });
      expect(reads).toBe(1);
    });

    test('holds a read that was already waiting when the tab was hidden', () => {
      act(() => {
        socketHandlers.attentionChanged();
        show('hidden');
        jest.advanceTimersByTime(60000);
      });
      expect(reads).toBe(0);
      act(() => { show('visible'); jest.advanceTimersByTime(60000); });
      expect(reads).toBe(1);
    });

    test('reads nothing on return when nothing changed', () => {
      act(() => {
        show('hidden');
        jest.advanceTimersByTime(60000);
        show('visible');
        jest.advanceTimersByTime(60000);
      });
      expect(reads).toBe(0);
    });
  });
});
