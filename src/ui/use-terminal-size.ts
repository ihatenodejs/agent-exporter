import {useStdout} from 'ink';
import {useEffect, useRef, useState} from 'react';

export interface TerminalSize {
  readonly columns: number;
  readonly rows: number;
}

const DEFAULT_RESIZE_DEBOUNCE_MS = 60;

const readStreamSize = (
  stdout: NodeJS.WritableStream | undefined,
): TerminalSize => {
  const ttyStream = stdout as Partial<NodeJS.WriteStream> | undefined;
  return {
    columns: ttyStream?.columns ?? 0,
    rows: ttyStream?.rows ?? 0,
  };
};

/**
 * Tracks terminal dimensions with a short debounce so rapid resize or font-zoom
 * bursts (e.g. Ghostty Cmd+/-) settle before triggering a full layout redraw.
 */
export function useTerminalSize(
  debounceMs = DEFAULT_RESIZE_DEBOUNCE_MS,
  onResizeSettled?: () => void,
): TerminalSize {
  const {stdout} = useStdout();
  const [size, setSize] = useState<TerminalSize>(() => readStreamSize(stdout));
  const sizeRef = useRef(size);
  const onResizeSettledRef = useRef(onResizeSettled);
  onResizeSettledRef.current = onResizeSettled;

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    const handleResize = (): void => {
      if (timer) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = undefined;
        const next = readStreamSize(stdout);
        const previous = sizeRef.current;
        if (next.columns === previous.columns && next.rows === previous.rows) {
          return;
        }
        sizeRef.current = next;
        onResizeSettledRef.current?.();
        setSize(next);
      }, debounceMs);
    };

    stdout.on('resize', handleResize);
    return () => {
      stdout.off('resize', handleResize);
      if (timer) {
        clearTimeout(timer);
      }
    };
  }, [stdout, debounceMs]);

  return size;
}
