import { test } from 'vitest';
import assert from 'node:assert/strict';
import React from 'react';

import { fireEvent, render, screen } from './react-test-environment.ts';
import { ModelPresetsSection } from '../src/tabs/settings/ModelPresetsSection.tsx';
import { TOOL_FORMAT_LABEL } from '../src/settings-sections.ts';
import { MANAGED_PRESET, MODEL_PRESET_ACTIONS } from './fixtures.ts';
import { modelPresetsSectionProps } from './model-presets-section-props.ts';

test('the tool call format input shows a named format, and auto as its placeholder', () => {
  const { unmount } = render(<ModelPresetsSection {...modelPresetsSectionProps({ ...MANAGED_PRESET, ToolFormat: 'qwen3_coder' })} />);
  assert.equal(screen.getByLabelText<HTMLInputElement>(TOOL_FORMAT_LABEL).value, 'qwen3_coder');
  unmount();

  render(<ModelPresetsSection {...modelPresetsSectionProps({ ...MANAGED_PRESET, ToolFormat: 'auto' })} />);
  const input = screen.getByLabelText<HTMLInputElement>(TOOL_FORMAT_LABEL);
  assert.equal(input.value, '');
  assert.equal(input.placeholder, 'auto');
});

test('editing the tool call format writes the name, and a blank input stores auto', () => {
  const calls: Array<[string, string]> = [];
  render(
    <ModelPresetsSection
      {...modelPresetsSectionProps(
        { ...MANAGED_PRESET, ToolFormat: 'qwen3_coder' },
        { ...MODEL_PRESET_ACTIONS, setString: (field, value) => calls.push([field, value]) },
      )}
    />,
  );

  const input = screen.getByLabelText(TOOL_FORMAT_LABEL);
  fireEvent.change(input, { target: { value: 'hermes' } });
  fireEvent.change(input, { target: { value: ' kimi ' } });
  fireEvent.change(input, { target: { value: '  ' } });

  assert.deepEqual(calls, [['ToolFormat', 'hermes'], ['ToolFormat', 'kimi'], ['ToolFormat', 'auto']]);
});

test('the tool call format input is inert for external inference servers', () => {
  render(<ModelPresetsSection {...modelPresetsSectionProps({ ...MANAGED_PRESET, ExternalServerEnabled: true })} />);

  const enclosure = screen.getByLabelText(TOOL_FORMAT_LABEL).closest('fieldset');
  assert.equal(enclosure?.disabled, true);
});
