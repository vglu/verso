import { describe, expect, it } from 'vitest';
import { headingFor } from '../src/lib/editor/references';

describe('a heading named twice', () => {
  const headings = [{ text: 'One' }, { text: 'Two' }, { text: 'One' }, { text: 'Step-2' }];

  it('is reached by its number', () => {
    expect(headingFor(headings, 'one')).toBe(headings[0]);
    expect(headingFor(headings, 'one-1')).toBe(headings[2]);
    expect(headingFor(headings, 'one-2')).toBeUndefined();
  });

  it('does not shadow a heading really called that', () => {
    expect(headingFor(headings, 'step-2')).toBe(headings[3]);
  });
});
