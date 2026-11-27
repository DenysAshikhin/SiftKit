import { test } from 'vitest';
import assert from 'node:assert/strict';
import React from 'react';

import { fireEvent, render, screen } from './react-test-environment.ts';
import { ModelPresetsSection } from '../src/tabs/settings/ModelPresetsSection.tsx';
import { DRAFT_MAX_ROWS_LABEL } from '../src/settings-sections.ts';
import { MANAGED_PRESET, MODEL_PRESET_ACTIONS } from './fixtures.ts';
import { modelPresetsSectionProps } from './model-presets-section-props.ts';

/** The ceiling also trims hybrid drafts, so the control stays visible while MTP speculation is off. */
test('the draft max rows input shows the preset value with speculation off', () => {
  render(<ModelPresetsSection {...modelPresetsSectionProps({ ...MANAGED_PRESET, SpeculativeEnabled: false, DraftMaxRows: 12 })} />);

  assert.equal(screen.getByLabelText<HTMLInputElement>(DRAFT_MAX_ROWS_LABEL).value, '12');
});

test('editing the draft max rows input writes the preset field', () => {
  const calls: Array<[string, number]> = [];
  render(
    <ModelPresetsSection
      {...modelPresetsSectionProps(
        { ...MANAGED_PRESET, DraftMaxRows: 0 },
        { ...MODEL_PRESET_ACTIONS, setInteger: (field, value) => calls.push([field, value]) },
      )}
    />,
  );

  fireEvent.change(screen.getByLabelText(DRAFT_MAX_ROWS_LABEL), { target: { value: '12' } });

  assert.deepEqual(calls, [['DraftMaxRows', 12]]);
});

test('the draft max rows input is inert for external inference servers', () => {
  render(<ModelPresetsSection {...modelPresetsSectionProps({ ...MANAGED_PRESET, ExternalServerEnabled: true })} />);

  const enclosure = screen.getByLabelText(DRAFT_MAX_ROWS_LABEL).closest('fieldset');
  assert.equal(enclosure?.disabled, true);
});