import { test } from 'vitest';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatTab } from '../src/tabs/ChatTab.tsx';
import { buildProps } from './chat-tab-fixture.ts';

test('web research stays disabled while health is unavailable but message screening remains independent', () => {
  const markup = renderToStaticMarkup(<ChatTab {...buildProps({
    webHealth: false,
    webHealthPending: false,
    webHealthError: 'gateway unavailable',
  })} />);

  assert.match(markup, /<button[^>]*disabled[^>]*aria-label="web search"/u);
  assert.doesNotMatch(markup, /<button[^>]*disabled[^>]*aria-label="Screen messages"/u);
  assert.match(markup, /You can still use chat/u);
  assert.match(markup, /home gateway/u);
  assert.match(markup, />Retry</u);
});

test('healthy web research can be toggled and explains gateway privacy', () => {
  const markup = renderToStaticMarkup(<ChatTab {...buildProps({
    webHealth: true,
    webHealthPending: false,
    screenMessagesEnabled: true,
  })} />);

  assert.doesNotMatch(markup, /<button[^>]*disabled[^>]*aria-label="web search"/u);
  assert.match(markup, /class="hchip on"[^>]*aria-label="Screen messages"/u);
  assert.match(markup, /prompt text to your home gateway/u);
  assert.match(markup, /<button[^>]*aria-pressed="true"[^>]*aria-label="Screen messages"/u);
});

test('pending web health keeps the saved web preference unavailable until the probe completes', () => {
  const markup = renderToStaticMarkup(<ChatTab {...buildProps({
    webHealth: null,
    webHealthPending: true,
    webSearchEnabled: true,
  })} />);

  assert.match(markup, /<button[^>]*disabled[^>]*aria-label="web search"/u);
  assert.match(markup, /Checking web gateway/u);
  assert.match(markup, /<button[^>]*aria-pressed="false"[^>]*aria-label="web search"/u);
});
