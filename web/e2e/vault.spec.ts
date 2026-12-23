import { expect, test } from '@playwright/test';

// All external requests are intercepted. These tests never use a Google account.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem('web-notes:google-access-token', JSON.stringify({
      accessToken: 'fake-browser-test-token', accountId: 'test-account',
      expiresAt: Date.now() + 3_600_000, scopes: [
        'https://www.googleapis.com/auth/drive',
        'https://www.googleapis.com/auth/calendar.events.readonly',
        'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
      ],
    }));
    localStorage.setItem('web-notes:selected-vault', JSON.stringify({ id: 'vault', name: 'Test vault' }));
  });
  await page.route('https://**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === 'accounts.google.com') {
      await route.fulfill({ contentType: 'application/javascript', body: 'window.google = { accounts: { oauth2: { initTokenClient: () => ({ requestAccessToken() {} }) } } };' });
      return;
    }
    if (url.hostname !== 'www.googleapis.com') {
      await route.abort();
      return;
    }
    const files = [
      { id: 'welcome', name: 'Welcome.md', mimeType: 'text/markdown', parents: ['vault'], modifiedTime: '2026-01-01T00:00:00Z' },
      { id: 'second', name: 'Second.md', mimeType: 'text/markdown', parents: ['vault'], modifiedTime: '2026-01-01T00:00:00Z' },
    ];
    if (url.pathname === '/calendar/v3/users/me/calendarList') {
      await route.fulfill({ json: { items: [
        { id: 'personal@example.com', summary: 'Personal', primary: true, accessRole: 'owner', backgroundColor: '#4f79a7' },
        { id: 'team@example.com', summary: 'Team', accessRole: 'reader', backgroundColor: '#4c9b69' },
      ] } });
    } else if (url.pathname.startsWith('/calendar/v3/calendars/')) {
      const team = url.pathname.includes('team%40example.com');
      await route.fulfill({ json: { items: [{
        id: team ? 'team-event' : 'personal-event',
        iCalUID: team ? 'team-event@example.com' : 'personal-event@example.com',
        summary: team ? 'Team planning' : 'Dentist',
        htmlLink: `https://calendar.google.com/calendar/event?eid=${team ? 'team' : 'personal'}`,
        start: { dateTime: team ? '2026-09-16T10:00:00Z' : '2026-09-15T08:30:00Z' },
        end: { dateTime: team ? '2026-09-16T11:00:00Z' : '2026-09-15T09:00:00Z' },
      }] } });
    } else if (url.pathname.endsWith('/files') && route.request().method() === 'GET') {
      await route.fulfill({ json: { files: url.searchParams.get('q')?.includes('.web-notes.json') ? [] : files } });
    } else if (url.searchParams.get('alt') === 'media') {
      await route.fulfill({ contentType: 'text/plain', body: url.pathname.endsWith('/welcome') ? '# Welcome\n\nA browser-tested note.\n' : '# Second\n\nAnother note.\n' });
    } else {
      await route.fulfill({ status: 500, json: { error: { message: `Unexpected test request: ${url.pathname}` } } });
    }
  });
});

test('block delete shortcuts remove the intended block and restore editor focus', async ({ page }) => {
  await page.route('https://www.googleapis.com/drive/v3/files/welcome?*', route => route.fulfill({
    contentType: 'text/plain', body: 'First\n\nSecond\n\nThird',
  }));
  await page.route('https://www.googleapis.com/upload/drive/v3/files/welcome?*', route => route.fulfill({
    json: { id: 'welcome', name: 'Welcome.md', mimeType: 'text/markdown', parents: ['vault'], modifiedTime: '2026-01-02T00:00:00Z' },
  }));
  await page.goto('/#/note/Welcome.md');
  const paragraphs = page.locator('.rich-markdown-content p');
  await paragraphs.first().click();
  await page.keyboard.press('Shift+Delete');
  await expect(paragraphs).toHaveText(['Second', 'Third']);
  await paragraphs.nth(1).hover();
  await page.getByRole('button', { name: 'Move block', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Delete block' })).toBeVisible();
  await page.keyboard.press('Delete');
  await expect(paragraphs).toHaveText(['Second']);
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.locator('.rich-markdown-content')).toBeFocused();
});

for (const query of [':smile', '/heading', '[[Second']) {
  test(`completion remains opaque while typing ${query}`, async ({ page }) => {
    await page.goto('/#/note/Welcome.md');
    const editable = page.locator('.rich-markdown-content');
    await editable.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.press('Enter');
    for (const character of query) {
      await page.keyboard.type(character);
      const popup = page.locator('.rich-completion-menu');
      if (await popup.count()) {
        // Reattaching Lexical's anchor must not restart an opacity animation.
        expect(await popup.evaluate(element => getComputedStyle(element).animationName)).toBe('none');
        await expect(popup).toHaveCSS('opacity', '1');
      }
    }
    await expect(page.locator('.rich-completion-menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.rich-completion-menu')).toHaveCount(0);
  });
}

for (const multiple of [false, true]) {
  test(`native grabber dragging moves ${multiple ? 'selected blocks' : 'one block'} and shows drop indicators`, async ({ page }) => {
    await page.route('https://www.googleapis.com/drive/v3/files/welcome?*', route => route.fulfill({
      contentType: 'text/plain', body: 'First\n\nSecond\n\nThird',
    }));
    await page.goto('/#/note/Welcome.md');
    const paragraphs = page.locator('.rich-markdown-content p');
    await expect(paragraphs).toHaveCount(3);
    if (multiple) {
      await paragraphs.first().click();
      await expect(page.locator('.rich-markdown-toolbar')).toBeVisible();
      await paragraphs.first().evaluate(first => {
        const second = first.nextElementSibling!;
        const range = document.createRange();
        range.setStart(first.querySelector('[data-lexical-text]')!.firstChild!, 0);
        const end = second.querySelector('[data-lexical-text]')!.firstChild!;
        range.setEnd(end, end.textContent!.length);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
      });
    }
    await paragraphs.first().hover();
    const handle = page.getByRole('button', { name: 'Move block', exact: true });
    await expect(handle).toBeVisible();
    const grip = (await handle.boundingBox())!;
    const destination = (await paragraphs.nth(2).boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height + 10, { steps: 5 });
    await page.mouse.move(destination.x + 5, destination.y + destination.height - 2, { steps: 15 });
    await expect(paragraphs.nth(2)).toHaveClass(/rich-block-drop-after/);
    await page.mouse.up();
    await expect(paragraphs).toHaveText(multiple ? ['Third', 'First', 'Second'] : ['Second', 'Third', 'First']);
  });
}

test('note tabs have equal widths, cap their width, and shrink together', async ({ page }) => {
  const names = ['Welcome.md', 'A.md', 'A considerably longer note title.md', 'Other.md', 'Last.md'];
  await page.route('https://www.googleapis.com/drive/v3/files?*', route => {
    const query = new URL(route.request().url()).searchParams.get('q') ?? '';
    return route.fulfill({ json: { files: query.includes('.web-notes.json') ? [] : names.map((name, index) => ({
      id: index === 0 ? 'welcome' : `tab-${index}`, name, mimeType: 'text/markdown', parents: ['vault'], modifiedTime: '2026-01-01T00:00:00Z',
    })) } });
  });
  await page.setViewportSize({ width: 1800, height: 900 });
  await page.goto('/#/note/Welcome.md');
  for (const name of names.slice(1)) {
    await page.getByRole('button', { name: name.replace(/\.md$/, ''), exact: true }).click({ button: 'middle' });
  }
  await expect(page.getByRole('tab')).toHaveCount(5);
  const widths = () => page.locator('.file-tab').evaluateAll(tabs => tabs.map(tab => tab.getBoundingClientRect().width));
  const wide = await widths();
  expect(wide.every(width => Math.abs(width - 220) < 1)).toBe(true);
  await page.setViewportSize({ width: 1000, height: 900 });
  await expect.poll(async () => Math.max(...await widths())).toBeLessThan(220);
  const narrow = await widths();
  expect(Math.max(...narrow) - Math.min(...narrow)).toBeLessThan(1);
});

test('Enter before a checked item creates an unchecked row that survives saving and reloading', async ({ page }) => {
  let body = '- [x] Existing';
  await page.route('https://www.googleapis.com/drive/v3/files/welcome?*', route =>
    route.fulfill({ contentType: 'text/plain', body }));
  await page.route('https://www.googleapis.com/upload/drive/v3/files/welcome?*', async (route) => {
    body = route.request().postData() ?? '';
    await route.fulfill({ json: { id: 'welcome', name: 'Welcome.md', mimeType: 'text/markdown', parents: ['vault'], modifiedTime: '2026-01-02T00:00:00Z' } });
  });
  await page.goto('/#/note/Welcome.md');
  const items = page.locator('.rich-markdown-content li[role="checkbox"]');
  await items.first().locator('[data-lexical-text]').click();
  await expect(page.locator('.rich-markdown-toolbar')).toBeVisible();
  await items.first().locator('[data-lexical-text]').evaluate(element => {
    window.getSelection()!.collapse(element.firstChild, 0);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await expect.poll(() => page.evaluate(() => window.getSelection()?.anchorOffset)).toBe(0);
  await page.keyboard.press('Enter');
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toHaveAttribute('aria-checked', 'false');
  await expect(items.nth(1)).toHaveAttribute('aria-checked', 'true');
  await expect(items.nth(1)).toHaveText('Existing');
  await expect.poll(() => body).toContain('[ ] &#x20;');
  await page.reload();
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toHaveAttribute('aria-checked', 'false');
  await expect(items.nth(1)).toHaveAttribute('aria-checked', 'true');
});

test('renders comment-backed events from primary and shared calendars', async ({ page }) => {
  const widget = '<!-- web-notes:calendar {"start":"2026-09-14","end":"2026-09-20","timezone":"Europe/London","calendars":["primary","team@example.com"]} -->';
  await page.route('https://www.googleapis.com/drive/v3/files/welcome?*', route => route.fulfill({ contentType: 'text/plain', body: `# This week\n\n${widget}\n` }));
  await page.goto('/#/note/Welcome.md');

  await expect(page.locator('.calendar-widget')).toBeVisible();
  await expect(page.getByText('Dentist')).toBeVisible();
  await expect(page.getByText('Team planning')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Team planning' })).toHaveAttribute('href', /calendar\.google\.com/);
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();
  await expect(page.locator('.cm-content')).toContainText('web-notes:calendar');
});

test('calendar picker has balanced controls and can select every discovered calendar', async ({ page }) => {
  await page.goto('/#/note/Welcome.md');
  await page.locator('.rich-markdown-content p').click();
  await page.getByRole('button', { name: 'Insert calendar' }).click();

  const modal = page.getByRole('dialog', { name: 'Insert calendar' });
  await expect(modal).toBeVisible();
  await expect(modal.getByText('Team (Primary)')).toHaveCount(0);
  await expect(modal.getByText('Personal (Primary)')).toBeVisible();
  await expect(modal.getByText('Team', { exact: true })).toBeVisible();
  const dateFont = await modal.getByLabel('Start date').evaluate((element) => getComputedStyle(element).fontFamily);
  const labelFont = await modal.getByText('Start date', { exact: true }).evaluate((element) => getComputedStyle(element).fontFamily);
  expect(dateFont).toBe(labelFont);

  await modal.getByLabel('Select all').check();
  await expect(modal.getByLabel('Personal (Primary)')).toBeChecked();
  await expect(modal.getByLabel('Team', { exact: true })).toBeChecked();

  const [cancelBox, insertBox] = await Promise.all([
    modal.getByRole('button', { name: 'Cancel' }).boundingBox(),
    modal.getByRole('button', { name: 'Insert', exact: true }).boundingBox(),
  ]);
  expect(cancelBox?.width).toBe(insertBox?.width);
  expect(cancelBox?.height).toBe(insertBox?.height);
});

test('opens rich text, switches to source, and follows browser history', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/#/note/Welcome.md');
  await expect(page.locator('.rich-markdown-content')).toContainText('A browser-tested note.');
  await page.getByRole('button', { name: 'Markdown', exact: true }).click();
  await expect(page.locator('.cm-content')).toContainText('A browser-tested note.');
  await page.keyboard.press('Control+K');
  await page.getByRole('combobox', { name: 'Find notes by title' }).fill('Second');
  await page.getByRole('option').first().click();
  await expect(page).toHaveURL(/Second/);
  await expect(page.locator('.rich-markdown-content, .cm-content')).toContainText('Another note.');
  await page.goBack();
  await expect(page.locator('.rich-markdown-content, .cm-content')).toContainText('A browser-tested note.');
  expect(errors).toEqual([]);
});

test('pasting a URL over selected rich text preserves its label', async ({ page }) => {
  await page.goto('/#/note/Welcome.md');
  const paragraph = page.locator('.rich-markdown-content p').first();
  await paragraph.click();
  await paragraph.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.locator('.rich-markdown-content').evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'https://example.com/page');
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect(paragraph.getByRole('link')).toHaveText('A browser-tested note.');
  await expect(paragraph.getByRole('link')).toHaveAttribute('href', 'https://example.com/page');
});

test('retains cached note after reload when Drive is unavailable', async ({ page }) => {
  await page.goto('/#/note/Welcome.md');
  await expect(page.locator('.rich-markdown-content')).toContainText('A browser-tested note.');
  await page.route('https://www.googleapis.com/**', (route) => route.fulfill({ status: 503, json: { error: { message: 'Drive unavailable' } } }));
  await page.reload();
  await expect(page.locator('.rich-markdown-content, .cm-content')).toContainText('A browser-tested note.');
  await expect(page.getByText(/Showing cached files/)).toBeVisible();
});

test('block background colours save as comments and survive reloading', async ({ page }) => {
  let savedText = '';
  await page.route('https://www.googleapis.com/upload/drive/v3/files/welcome?*', async (route) => {
    savedText = route.request().postData() ?? '';
    await route.fulfill({ json: { id: 'welcome', name: 'Welcome.md', mimeType: 'text/markdown', parents: ['vault'], modifiedTime: '2026-01-02T00:00:00Z' } });
  });
  await page.goto('/#/note/Welcome.md');
  const paragraph = page.locator('.rich-markdown-content p').filter({ hasText: 'A browser-tested note.' });
  await paragraph.hover();
  await page.getByRole('button', { name: 'Move block' }).click();
  await page.getByRole('menuitemradio', { name: 'yellow background' }).click();
  await expect(paragraph).toHaveCSS('background-color', 'rgb(250, 240, 196)');
  await expect.poll(() => savedText).toContain('<!-- web-notes:background=yellow -->');
  await page.route('https://www.googleapis.com/drive/v3/files/welcome?*', route => route.fulfill({ contentType: 'text/plain', body: savedText }));
  await page.reload();
  await expect(paragraph).toHaveAttribute('data-block-background', 'yellow');
  await expect(page.getByText(/Rich text normalization changed/)).toHaveCount(0);
});

test('coloured list items extend their highlight behind native markers', async ({ page }) => {
  await page.route('https://www.googleapis.com/drive/v3/files/welcome?*', route => route.fulfill({
    contentType: 'text/plain',
    body: [
      '- Bullet <!-- web-notes:background=green -->',
      '',
      '1. Ordered <!-- web-notes:background=blue -->',
      '',
      '- [ ] Todo <!-- web-notes:background=red -->',
    ].join('\n'),
  }));
  await page.goto('/#/note/Welcome.md');

  const bulletShadow = await page.locator('li').filter({ hasText: 'Bullet' }).evaluate(element => getComputedStyle(element).boxShadow);
  const orderedShadow = await page.locator('li').filter({ hasText: 'Ordered' }).evaluate(element => getComputedStyle(element).boxShadow);
  const todoShadow = await page.locator('li[role="checkbox"]').evaluate(element => getComputedStyle(element).boxShadow);

  expect(bulletShadow).toContain('-24px 0px 0px 3px');
  expect(orderedShadow).toContain('-32px 0px 0px 3px');
  expect(todoShadow).not.toContain('-24px 0px 0px 3px');
  expect(todoShadow).not.toContain('-32px 0px 0px 3px');
});

test('consecutive list items with matching colours share square inner corners', async ({ page }) => {
  await page.route('https://www.googleapis.com/drive/v3/files/welcome?*', route => route.fulfill({
    contentType: 'text/plain',
    body: [
      '- First <!-- web-notes:background=blue -->',
      '- Second <!-- web-notes:background=blue -->',
      '- Different <!-- web-notes:background=green -->',
    ].join('\n'),
  }));
  await page.goto('/#/note/Welcome.md');

  const items = page.locator('.rich-markdown-content li');
  await expect(items).toHaveCount(3);
  const corners = await items.evaluateAll(elements => elements.map(element => {
    const style = getComputedStyle(element);
    return [style.borderTopLeftRadius, style.borderBottomLeftRadius];
  }));

  expect(corners).toEqual([
    ['4px', '0px'],
    ['0px', '4px'],
    ['4px', '4px'],
  ]);
});

test('aligns rich checklist text and markers with ordinary list content', async ({ page }) => {
  await page.route('https://www.googleapis.com/drive/v3/files/welcome?*', route => route.fulfill({
    contentType: 'text/plain',
    body: '- Ordinary item\n\nParagraph\n\n- [ ] To-do item <!-- web-notes:background=green -->',
  }));
  await page.goto('/#/note/Welcome.md');

  const ordinary = page.locator('.rich-markdown-content li').filter({ hasText: 'Ordinary item' });
  const todo = page.locator('.rich-markdown-content li[role="checkbox"]');
  await expect(todo).toHaveAttribute('data-block-background', 'green');
  const alignment = await Promise.all([ordinary, todo].map(async (item) => {
    const text = item.locator('[data-lexical-text]').first();
    return { item: await item.boundingBox(), text: await text.boundingBox() };
  }));
  expect(Math.abs(alignment[0].text!.x - alignment[1].text!.x)).toBeLessThanOrEqual(1);
  // The checklist LI extends into the marker gutter while its padded text
  // remains aligned with an ordinary list item. Lexical uses this wider box
  // to hit-test clicks on the generated checkbox marker.
  expect(alignment[0].item!.x - alignment[1].item!.x).toBeCloseTo(24, 0);

  const verticalOffset = await todo.evaluate((element) => {
    const row = getComputedStyle(element);
    const marker = getComputedStyle(element, '::before');
    return Math.abs(Number.parseFloat(marker.top) + Number.parseFloat(marker.height) / 2 - Number.parseFloat(row.lineHeight) / 2);
  });
  expect(verticalOffset).toBeLessThanOrEqual(1);

  const todoBox = await todo.boundingBox();
  expect(todoBox).not.toBeNull();
  await todo.click({ position: { x: 8, y: todoBox!.height / 2 } });
  await expect(todo).toHaveAttribute('aria-checked', 'true');
});

test('hides a block grabber when its block scrolls behind the note header', async ({ page }) => {
  const body = Array.from({ length: 50 }, (_, index) => `Paragraph ${index + 1}`).join('\n\n');
  await page.route('https://www.googleapis.com/drive/v3/files/welcome?*', route => route.fulfill({
    contentType: 'text/plain',
    body,
  }));
  await page.goto('/#/note/Welcome.md');

  await page.locator('.rich-markdown-content p').first().hover();
  const handle = page.getByRole('button', { name: 'Move block' });
  await expect(handle).toBeVisible();

  await page.locator('.mdxeditor-root-contenteditable').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(handle).toBeHidden();
});

test('autosaves rich-text changes through the Drive adapter', async ({ page }) => {
  let savedText = '';
  await page.route('https://www.googleapis.com/upload/drive/v3/files/welcome?*', async (route) => {
    expect(route.request().method()).toBe('PATCH');
    savedText = route.request().postData() ?? '';
    await route.fulfill({ json: {
      id: 'welcome', name: 'Welcome.md', mimeType: 'text/markdown',
      parents: ['vault'], modifiedTime: '2026-01-02T00:00:00Z',
    } });
  });
  await page.goto('/#/note/Welcome.md');
  const editor = page.locator('.rich-markdown-content');
  await expect(editor).toContainText('A browser-tested note.');
  await editor.fill('Edited in a real browser');
  await expect.poll(() => savedText).toContain('Edited in a real browser');
  await expect(editor).toContainText('Edited in a real browser');
});

for (const width of [320, 390]) {
  test(`mobile ${width}px keeps the note full width and uses a dismissible file drawer`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/#/note/Welcome.md');
    const editor = page.locator('.rich-markdown-content');
    await expect(editor).toContainText('A browser-tested note.');
    await expect(page.getByRole('button', { name: 'Show file sidebar' })).toBeVisible();
    const viewer = await page.locator('.workspace-viewer').boundingBox();
    expect(viewer?.width).toBe(width);
    expect(viewer!.y).toBeLessThan(90);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.screenshot({ path: testInfo.outputPath('mobile.png') });
    await page.getByRole('button', { name: 'Show file sidebar' }).click();
    await expect(page.getByRole('complementary', { name: 'Vault files' })).toBeVisible();
    await expect(page.locator('.sidebar-container')).toHaveCSS('left', '0px');
    await expect(page.locator('.sidebar')).toHaveCSS('opacity', '1');
    await page.screenshot({ path: testInfo.outputPath('drawer.png') });
    await page.locator('.tree-item').filter({ hasText: 'Second' }).click();
    await expect(editor).toContainText('Another note.');
    await expect(page.getByRole('button', { name: 'Show file sidebar' })).toBeVisible();
    await page.getByRole('button', { name: 'Show file sidebar' }).click();
    await page.getByRole('button', { name: 'Close file sidebar', exact: true }).click({ position: { x: width - 8, y: 120 } });
    await expect(page.getByRole('button', { name: 'Show file sidebar' })).toBeFocused();
    await page.getByRole('button', { name: 'Show file sidebar' }).click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Show file sidebar' })).toBeFocused();
    await page.getByRole('button', { name: 'Show file sidebar' }).click();
    await page.getByRole('button', { name: 'Open options menu' }).click();
    await page.getByRole('menuitem', { name: 'Dark mode' }).click();
    await expect(page.locator('.header-menu-popover')).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath('dark.png') });
  });
}

test('three typed hyphens immediately create a horizontal rule', async ({ page }) => {
  await page.goto('/#/note/Welcome.md');
  await page.locator('.rich-markdown-content p').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('---');
  await expect(page.locator('.rich-markdown-content hr')).toHaveCount(1);
  await page.keyboard.type('After rule');
  await expect(page.locator('.rich-markdown-content p').last()).toHaveText('After rule');
});

for (const [label, markdown] of [['bold', '**Text**'], ['italic', '*Text*'], ['code', '`Text`'], ['strikethrough', '~~Text~~']]) {
  for (const key of ['Enter', 'Shift+Enter']) {
    test(`${key} clears ${label} for newly typed text`, async ({ page }) => {
      await page.route('https://www.googleapis.com/drive/v3/files/welcome?*', route => route.fulfill({ contentType: 'text/plain', body: markdown }));
      await page.goto('/#/note/Welcome.md');
      const editor = page.locator('.rich-markdown-content');
      await editor.click();
      await page.keyboard.press('Control+End');
      await page.keyboard.press(key);
      await page.keyboard.type('Plain');
      await expect(editor).toContainText('Plain');
      await expect(editor.locator('strong, em, code, del, s').filter({ hasText: 'Plain' })).toHaveCount(0);
    });
  }
}

test('checking a task far below the caret keeps the note scrolled in place', async ({ page }) => {
  const body = Array.from({ length: 90 }, (_, i) => '- [ ] Task ' + i).join('\n');
  await page.route('https://www.googleapis.com/drive/v3/files/welcome?*', route => route.fulfill({ contentType: 'text/plain', body }));
  await page.goto('/#/note/Welcome.md');
  const tasks = page.locator('.rich-markdown-content li[role="checkbox"]');
  let saved = false;
  await page.route('https://www.googleapis.com/upload/drive/v3/files/welcome?*', async route => {
    await route.fulfill({ json: { id: 'welcome', name: 'Welcome.md', modifiedTime: '2026-01-02T00:00:00Z' } });
    saved = true;
  });
  await expect(tasks).toHaveCount(90);
  await tasks.first().locator('span').first().click();
  const scroller = page.locator('.mdxeditor-root-contenteditable');
  const before = await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
  expect(before).toBeGreaterThan(500);
  await tasks.last().click({ position: { x: 8, y: 10 } });
  await expect(tasks.last()).toHaveAttribute('aria-checked', 'true');
  await expect(tasks.last()).not.toBeFocused();
  await expect.poll(() => saved).toBe(true);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await scroller.evaluate(el => el.scrollTop)).toBeCloseTo(before, 0);
});

for (const marker of ['*', '-']) test(`keeps separated checklists editable and preserves the gap when saved (${marker})`, async ({ page }) => {
  let body = `* [ ] First\n* [x] Second\n\n\n${marker} [ ] Third\n${marker} [x] Fourth`;
  await page.route('https://www.googleapis.com/drive/v3/files/welcome?*', route => route.fulfill({ contentType: 'text/plain', body }));
  await page.route('https://www.googleapis.com/upload/drive/v3/files/welcome?*', async route => {
    body = route.request().postData() ?? '';
    await route.fulfill({ json: { id: 'welcome', name: 'Welcome.md', modifiedTime: '2026-01-02T00:00:00Z' } });
  });
  await page.goto('/#/note/Welcome.md');
  const tasks = page.locator('.rich-markdown-content li[role="checkbox"]');
  await expect(tasks).toHaveCount(4, { timeout: 5000 });
  await tasks.first().click({ position: { x: 8, y: 10 } });
  await expect.poll(() => body).toMatch(/\[x\] First\n\* \[x\] Second\n\n+\* \[ \] Third/);
});
