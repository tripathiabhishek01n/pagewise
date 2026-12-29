// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { roundEstimate } from '../engine/index.ts';

const numbers = new Intl.NumberFormat('en-GB');
export const count = (n: number): string => numbers.format(n);
export const estimate = (n: number): string => count(roundEstimate(n));
export const plural = (n: number, one: string, many = `${one}s`): string => `${count(n)} ${n === 1 ? one : many}`;
export const milliseconds = (ms: number): string => (ms < 0.1 ? 'under 0.1 ms' : `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`);

/** Current width of an element, for drawings that lay themselves out in pixels. */
export function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}
