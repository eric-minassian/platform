import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test } from 'vitest';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './select.tsx';

test('an option shows what it holds, never its value, composed or plain', async () => {
  render(
    <Select
      items={[
        { value: 'event:$dead_click', label: '$dead_click' },
        { value: 'page:/search', label: 'Viewed /search' },
        { value: 'US', label: 'United States' },
      ]}
      defaultValue="page:/search"
    >
      <SelectTrigger aria-label="Step">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="event:$dead_click">
          <span className="font-mono">$dead_click</span>
        </SelectItem>
        <SelectItem value="page:/search">
          <span>Viewed </span>
          <span className="font-mono">/search</span>
        </SelectItem>
        <SelectItem value="US">United States</SelectItem>
      </SelectContent>
    </Select>,
  );
  const trigger = screen.getByRole('combobox', { name: 'Step' });
  expect(trigger.textContent).toBe('Viewed /search');
  await userEvent.click(trigger);
  const options = await screen.findAllByRole('option');
  expect(options.map((o) => o.textContent)).toEqual(['$dead_click', 'Viewed /search', 'United States']);
  // The composed one keeps its parts (the route in mono), not a flattened label.
  expect(options[1]!.querySelector('.font-mono')?.textContent).toBe('/search');
});
