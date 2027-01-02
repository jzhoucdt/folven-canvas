import { useLayoutEffect, useState } from 'react';

type Politeness = 'polite' | 'assertive';
type Listener = (message: string, politeness: Politeness) => void;

const listeners = new Set<Listener>();

export function announceLiveMessage(message: string, politeness: Politeness = 'polite'): void {
  const trimmed = message.trim();
  if (trimmed) {
    for (const listener of listeners) listener(trimmed, politeness);
  }
}

export function LiveAnnouncer() {
  const [polite, setPolite] = useState('');
  const [assertive, setAssertive] = useState('');

  useLayoutEffect(() => {
    const messages = { polite: '', assertive: '' };
    const timers: Partial<Record<Politeness, number>> = {};

    const announce: Listener = (message, politeness) => {
      const setMessage = politeness === 'assertive' ? setAssertive : setPolite;
      window.clearTimeout(timers[politeness]);
      if (messages[politeness] === message) {
        setMessage('');
        timers[politeness] = window.setTimeout(() => setMessage(message), 20);
      } else {
        messages[politeness] = message;
        setMessage(message);
      }
    };

    listeners.add(announce);
    return () => {
      listeners.delete(announce);
      window.clearTimeout(timers.polite);
      window.clearTimeout(timers.assertive);
    };
  }, []);

  return <>
    <div className="sr-only" role="status" aria-atomic="true">{polite}</div>
    <div className="sr-only" role="alert" aria-atomic="true">{assertive}</div>
  </>;
}
