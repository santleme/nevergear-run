import { describe, expect, it } from 'vitest';
import { bindPageLifecycle } from '../src/game/pageLifecycle.ts';

function transition(type: 'pagehide' | 'pageshow', persisted: boolean): PageTransitionEvent {
  const event = new Event(type);
  Object.defineProperty(event, 'persisted', { value: persisted });
  return event as PageTransitionEvent;
}

describe('bindPageLifecycle', () => {
  it('pauses without disposing on persisted pagehide and resumes on persisted pageshow', () => {
    const target = new EventTarget();
    const events: string[] = [];
    bindPageLifecycle(target as unknown as Window, {
      pause: () => void events.push('pause'),
      resume: () => void events.push('resume'),
      dispose: () => void events.push('dispose'),
    });

    // Initial load pageshow (persisted = false) does not trigger resume.
    target.dispatchEvent(transition('pageshow', false));
    target.dispatchEvent(transition('pagehide', true));
    target.dispatchEvent(transition('pageshow', true));
    target.dispatchEvent(transition('pagehide', true));
    target.dispatchEvent(transition('pageshow', true));

    expect(events).toEqual(['pause', 'resume', 'pause', 'resume']);
  });

  it('disposes exactly once on non-persisted pagehide and never resumes afterwards', () => {
    const target = new EventTarget();
    const events: string[] = [];
    bindPageLifecycle(target as unknown as Window, {
      pause: () => void events.push('pause'),
      resume: () => void events.push('resume'),
      dispose: () => void events.push('dispose'),
    });

    target.dispatchEvent(transition('pagehide', false));
    target.dispatchEvent(transition('pagehide', false));
    target.dispatchEvent(transition('pageshow', true));

    expect(events).toEqual(['pause', 'dispose', 'pause']);
  });
});
