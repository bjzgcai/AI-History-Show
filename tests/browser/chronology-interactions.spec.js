const { test, expect } = require('@playwright/test');

test.beforeEach(async ({ page }) => {
    // The overview and detail flows in this suite do not use the legacy globe.
    await page.route('https://cdn.jsdelivr.net/npm/three@*/build/three.min.js', (route) => route.abort());
});

async function openChronology(page) {
    await page.goto('/index.html');
    const scroller = page.locator('.chrono-scroll');
    await expect(scroller).toBeVisible();
    return scroller;
}

async function getVisibleCardPoint(scroller, excludedEventId = '') {
    return scroller.evaluate((element, excludedId) => {
        const bounds = element.getBoundingClientRect();
        const card = Array.from(element.querySelectorAll('.chrono-event-card')).find((item) => {
            if (item.dataset.eventId === excludedId) return false;
            const box = item.getBoundingClientRect();
            const centerX = box.x + box.width / 2;
            const centerY = box.y + box.height / 2;
            return (
                centerX > bounds.x + 48 &&
                centerX < bounds.right - 48 &&
                centerY > bounds.y + 20 &&
                centerY < Math.min(bounds.bottom, window.innerHeight) - 20
            );
        });
        if (!card) return null;
        const box = card.getBoundingClientRect();
        return {
            eventId: card.dataset.eventId,
            x: box.x + box.width / 2,
            y: box.y + box.height / 2
        };
    }, excludedEventId);
}

async function performTouchSwipe(page, options) {
    const { x, y, xDistance = 0, yDistance = 0, steps = 12 } = options;
    const session = await page.context().newCDPSession(page);
    try {
        await session.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ x, y, id: 1 }]
        });
        for (let step = 1; step <= steps; step += 1) {
            await session.send('Input.dispatchTouchEvent', {
                type: 'touchMove',
                touchPoints: [
                    {
                        x: x + (xDistance * step) / steps,
                        y: y + (yDistance * step) / steps,
                        id: 1
                    }
                ]
            });
        }
        await session.send('Input.dispatchTouchEvent', {
            type: 'touchEnd',
            touchPoints: []
        });
    } finally {
        await session.detach();
    }
}

async function waitForScrollToSettle(page, timeout = 8000) {
    // A tap dispatched while a touch swipe's momentum is still scrolling is
    // treated as a scroll gesture, so Chromium suppresses the synthetic click.
    // Wait for both the page and the mobile rail to stop moving before tapping.
    await expect
        .poll(
            async () => {
                const before = await page.evaluate(() => [
                    window.scrollY,
                    document.querySelector('.chrono-mobile-rail')?.scrollLeft ?? 0
                ]);
                await page.waitForTimeout(150);
                const after = await page.evaluate(() => [
                    window.scrollY,
                    document.querySelector('.chrono-mobile-rail')?.scrollLeft ?? 0
                ]);
                return Math.max(Math.abs(after[0] - before[0]), Math.abs(after[1] - before[1]));
            },
            { timeout }
        )
        .toBeLessThan(1);
}

function getMaximumScrollOffset(page, axis) {
    return page.evaluate(async (direction) => {
        const sampleUntil = window.performance.now() + 250;
        let maximum = 0;
        do {
            const offset =
                direction === 'horizontal' ? document.querySelector('.chrono-mobile-rail').scrollLeft : window.scrollY;
            maximum = Math.max(maximum, Math.abs(offset));
            await new Promise((resolve) => window.setTimeout(resolve, 16));
        } while (window.performance.now() < sampleUntil);
        return maximum;
    }, axis);
}

async function getMobileMastheadLayout(masthead) {
    const controls = ['.brand-image', '.topbar-language-toggle', '#aboutTrigger'];
    for (const selector of controls) {
        await expect(masthead.locator(selector)).toBeInViewport({ ratio: 1 });
    }
    return masthead.evaluate((header, selectors) => {
        const bounds = header.getBoundingClientRect();
        const styles = window.getComputedStyle(header);
        return {
            top: bounds.top,
            height: bounds.height,
            background: styles.backgroundColor,
            divider: styles.borderBottomColor,
            controls: selectors.map((selector) => {
                const rect = header.querySelector(selector).getBoundingClientRect();
                return { x: rect.x - bounds.x, y: rect.y - bounds.y, width: rect.width, height: rect.height };
            })
        };
    }, controls);
}

function getStoryTextLayout(storyLink) {
    return storyLink.locator(':scope > span').evaluate(async (label) => {
        await document.fonts.ready;
        const range = document.createRange();
        range.selectNodeContents(label);
        const rects = [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
        const lineHeight = window.parseFloat(window.getComputedStyle(label).lineHeight);
        const firstLineTop = rects[0]?.top ?? 0;
        const bounds = label.getBoundingClientRect();
        return {
            lines: new Set(rects.map((rect) => Math.round((rect.top - firstLineTop) / lineHeight))).size,
            textFits: rects.every(
                (rect) =>
                    rect.left >= bounds.left - 1 &&
                    rect.right <= bounds.right + 1 &&
                    rect.top >= bounds.top - 1 &&
                    rect.bottom <= bounds.bottom + 1
            ),
            pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth
        };
    });
}

test('@desktop desktop wheel and card drag follow the scaled timeline', async ({ page }) => {
    const scroller = await openChronology(page);
    const metrics = await scroller.evaluate((element) => {
        element.scrollLeft = 1000;
        const bounds = element.getBoundingClientRect();
        return {
            scale: bounds.width / element.clientWidth,
            scrollLeft: element.scrollLeft,
            x: bounds.x,
            y: bounds.y,
            width: bounds.width,
            height: bounds.height
        };
    });

    await page.mouse.move(metrics.x + metrics.width / 2, metrics.y + metrics.height / 2);
    await page.mouse.wheel(0, 600);
    let wheelVisualDelta = 0;
    await expect
        .poll(async () => {
            wheelVisualDelta =
                ((await scroller.evaluate((element) => element.scrollLeft)) - metrics.scrollLeft) * metrics.scale;
            return wheelVisualDelta;
        })
        .toBeGreaterThan(580);
    expect(wheelVisualDelta).toBeLessThan(620);

    await scroller.evaluate((element) => {
        element.scrollLeft = 5000;
    });
    const dragStart = await getVisibleCardPoint(scroller);
    expect(dragStart).not.toBeNull();
    const beforeDrag = await scroller.evaluate((element) => element.scrollLeft);

    await page.mouse.move(dragStart.x, dragStart.y);
    await page.mouse.down();
    await page.mouse.move(dragStart.x - 500, dragStart.y, { steps: 12 });
    await page.mouse.up();

    const afterDrag = await scroller.evaluate((element) => element.scrollLeft);
    const dragVisualDelta = (afterDrag - beforeDrag) * metrics.scale;
    expect(dragVisualDelta).toBeGreaterThan(480);
    expect(dragVisualDelta).toBeLessThan(520);
    await expect(page).toHaveURL(/\/index\.html$/);

    const otherCard = await getVisibleCardPoint(scroller, dragStart.eventId);
    expect(otherCard).not.toBeNull();
    await page.mouse.click(otherCard.x, otherCard.y);
    await expect(page).toHaveURL(new RegExp(`uiMode=detail&event=${otherCard.eventId}`));
});

test('@mobile all story filters fit on the first screen in portrait and landscape', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/index.html');

    const storyFilter = page.locator('.chrono-mobile-start');
    const buttons = storyFilter.locator('[data-filter-id]');
    const viewports = [
        { width: 320, height: 568 },
        { width: 390, height: 680 },
        { width: 500, height: 300 },
        { width: 568, height: 320 },
        { width: 844, height: 390 },
        { width: 956, height: 440 }
    ];

    for (const { width, height } of viewports) {
        await test.step(`${width}×${height}`, async () => {
            await page.setViewportSize({ width, height });
            const mode = width > height ? 'landscape' : 'portrait';
            await expect(page.locator(`.chrono-mobile.is-mobile-${mode}`)).toBeVisible();
            await expect(buttons).toHaveCount(5);

            for (const locale of ['zh', 'en']) {
                await page.evaluate((nextLocale) => window.I18n.setLocale(nextLocale), locale);
                await page.evaluate(() => document.fonts.ready);
                for (const button of await buttons.all()) {
                    await expect(button).toBeInViewport({ ratio: 1 });
                    const bounds = await button.boundingBox();
                    const titleLines = await button.locator('strong').evaluate((element) => {
                        const range = document.createRange();
                        range.selectNodeContents(element);
                        return [...range.getClientRects()].map((line) => line.toJSON());
                    });
                    expect(bounds.height).toBeGreaterThanOrEqual(44);
                    expect(titleLines.length).toBeGreaterThan(0);
                    for (const line of titleLines) {
                        expect(line.top).toBeGreaterThanOrEqual(bounds.y - 1);
                        expect(line.bottom).toBeLessThanOrEqual(bounds.y + bounds.height + 1);
                        expect(line.left).toBeGreaterThanOrEqual(bounds.x - 1);
                        expect(line.right).toBeLessThanOrEqual(bounds.x + bounds.width + 1);
                    }
                }
                const aboutLines = await page.locator('#aboutTrigger').evaluate((button) => {
                    const range = document.createRange();
                    range.selectNodeContents(button);
                    return range.getClientRects().length;
                });
                expect(aboutLines).toBe(1);
                if (mode === 'landscape') {
                    await expect(page.locator('.chrono-event-card').first()).toBeInViewport({ ratio: 1 });
                }
            }
        });
    }

    const lastStoryFilter = storyFilter.locator('[data-filter-id="deep-learning"]');
    await lastStoryFilter.tap();
    await expect(lastStoryFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(page).toHaveURL(/storylineFilter=deep-learning/);
});

test('@mobile portrait scroll keeps the masthead and returns to the Story filters', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 680 });
    await page.goto('/index.html');
    const overview = page.locator('.chrono-mobile.is-mobile-portrait');
    const returnButton = page.locator('#chronoReturnToStorylines');
    const masthead = page.locator('.stage-topbar');
    await expect(overview).toBeVisible();
    await expect(returnButton).toBeHidden();

    await performTouchSwipe(page, { x: 195, y: 590, yDistance: -280 });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(120);
    await performTouchSwipe(page, { x: 195, y: 590, yDistance: -280 });
    await expect(returnButton).toBeVisible();
    await expect(masthead.locator('.brand-lockup')).toBeInViewport({ ratio: 1 });
    await expect(masthead.getByText('EN', { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(masthead.getByText('ABOUT', { exact: true })).toBeInViewport({ ratio: 1 });
    expect(Math.abs(await masthead.evaluate((element) => element.getBoundingClientRect().top))).toBeLessThanOrEqual(1);
    await expect(overview.locator('.chrono-storyline-strip')).not.toBeInViewport();

    await waitForScrollToSettle(page);
    await returnButton.tap();
    await expect.poll(() => getMaximumScrollOffset(page, 'vertical')).toBeLessThan(2);
    await expect(returnButton).toBeHidden();
    await expect(overview.locator('.chrono-mobile-filter-title')).toBeFocused();
    await expect(overview.locator('[data-filter-id="all"]')).toHaveAttribute('aria-pressed', 'true');
});

test('@mobile the overview and detail share one masthead in portrait and both landscape sizes', async ({ page }) => {
    const masthead = page.locator('.stage-topbar');
    const storyLink = page.getByRole('link', { name: '查看AI 的人文与情绪周期' });
    const viewports = [
        { width: 390, height: 680, mastheadHeight: 66 },
        { width: 844, height: 390, mastheadHeight: 54 },
        { width: 520, height: 260, mastheadHeight: 46 }
    ];

    for (const { width, height, mastheadHeight } of viewports) {
        await test.step(`${width}×${height}`, async () => {
            await page.setViewportSize({ width, height });
            await page.goto('/index.html');
            await expect(page.locator('.chrono-mobile')).toBeVisible();
            await page.evaluate(() => document.fonts.ready);
            const overviewLayout = await getMobileMastheadLayout(masthead);
            expect(overviewLayout.height).toBe(mastheadHeight);

            await page.goto('/index.html?uiMode=detail&event=milestone-humanistic-cycle-ancient-hephaestus-automata');
            await expect(storyLink).toBeInViewport({ ratio: 1 });
            await expect(masthead.getByRole('link', { name: '查看AI 的人文与情绪周期' })).toHaveCount(0);
            expect(await storyLink.evaluate((link) => Boolean(link.closest('.ui-detail-storyline')))).toBe(true);
            await page.evaluate(() => document.fonts.ready);
            expect(await getMobileMastheadLayout(masthead)).toEqual(overviewLayout);
            const mastheadBottom = await masthead.evaluate((element) => element.getBoundingClientRect().bottom);
            const storyTop = await storyLink.evaluate((element) => element.getBoundingClientRect().top);
            expect(storyTop).toBeGreaterThanOrEqual(mastheadBottom - 1);

            if (height > width) {
                await page.evaluate(() => window.scrollTo(0, 300));
                await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(66);
                await expect
                    .poll(() => masthead.evaluate((element) => Math.abs(element.getBoundingClientRect().top)))
                    .toBeLessThanOrEqual(1);
                await expect(masthead.locator('#homeLink')).toBeInViewport({ ratio: 1 });
                await expect(masthead.getByText('EN', { exact: true })).toBeInViewport({ ratio: 1 });
                await expect(masthead.getByText('ABOUT', { exact: true })).toBeInViewport({ ratio: 1 });
                await masthead.locator('#languageToggle').focus();
                await page.keyboard.press('Tab');
                await expect(storyLink).toBeFocused();
                await expect(storyLink).toBeInViewport({ ratio: 1 });
            } else {
                const [hero, image] = await page.locator('.ui-detail-left').evaluate((element) =>
                    ['.ui-detail-hero', '.ui-detail-image-stage'].map((selector) => {
                        const { top, left, right } = element.querySelector(selector).getBoundingClientRect();
                        return { top, left, right };
                    })
                );
                expect(image.left).toBeGreaterThan(hero.right);
                expect(Math.abs(image.top - hero.top)).toBeLessThanOrEqual(1);
            }
        });
    }

    const logo = masthead.locator('.brand-image');
    await expect(logo).toHaveAttribute('src', 'resources/images/ui/brand-transparent.png');
    const alpha = await logo.evaluate(async (image) => {
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        return {
            corners: [
                pixels[3],
                pixels[canvas.width * 4 - 1],
                pixels[pixels.length - canvas.width * 4 + 3],
                pixels.at(-1)
            ],
            hasVisibleArtwork: pixels.some((channel, index) => index % 4 === 3 && channel >= 200),
            blendMode: window.getComputedStyle(image).mixBlendMode
        };
    });
    expect(alpha).toEqual({ corners: [0, 0, 0, 0], hasVisibleArtwork: true, blendMode: 'normal' });
});

test('@mobile short landscape keeps event titles above the fixed audio player', async ({ page }) => {
    for (const { width, height, event, english, name } of [
        { width: 480, height: 240, event: 'milestone-1966-eliza', name: 'ELIZA' },
        { width: 520, height: 260, event: 'milestone-1966-eliza', name: 'ELIZA' },
        {
            width: 520,
            height: 260,
            event: 'milestone-gaming-ai-2000s-alphacat',
            english: true,
            name: 'Chinese Chess Engines: Search and Learned Evaluation'
        }
    ]) {
        await page.setViewportSize({ width, height });
        await page.goto(`/index.html?uiMode=detail&event=${event}`);
        if (english) await page.evaluate(() => window.I18n.setLocale('en'));
        const title = page.locator('.ui-detail-title');
        const audio = page.locator('#uiAudioPlayer');
        await expect(title).toHaveText(name);
        await expect(audio).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        const titleBottom = await title.evaluate((element) => element.getBoundingClientRect().bottom);
        const audioTop = await audio.evaluate((element) => element.getBoundingClientRect().top);
        expect(titleBottom).toBeLessThanOrEqual(audioTop);
    }
});

test('@mobile landscape swipe, return, rotation and detail navigation preserve the Story', async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto('/index.html');
    const landscape = page.locator('.chrono-mobile.is-mobile-landscape');
    const rail = landscape.locator('.chrono-mobile-rail');
    const gamesFilter = page.locator('[data-filter-id="gaming-ai"]');
    const returnButton = page.locator('#chronoReturnToStorylines');
    await expect(landscape).toBeVisible();
    await gamesFilter.tap();
    await expect(page).toHaveURL(/storylineFilter=gaming-ai/);
    await expect(returnButton).toBeHidden();

    await page.mouse.move(770, 240);
    await page.mouse.wheel(0, 32);
    await expect.poll(() => rail.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    await rail.evaluate((element) => (element.scrollLeft = 0));

    const firstCard = await landscape.locator('.chrono-event-card').first().elementHandle();
    await performTouchSwipe(page, { x: 770, y: 240, xDistance: -550 });
    await expect(returnButton).toBeVisible();
    await expect(landscape.locator('.chrono-mobile-start')).not.toBeInViewport();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);

    await waitForScrollToSettle(page);
    await returnButton.tap();
    await expect.poll(() => getMaximumScrollOffset(page, 'horizontal')).toBeLessThan(2);
    await expect(returnButton).toBeHidden();
    await expect(gamesFilter).toHaveAttribute('aria-pressed', 'true');
    expect(await firstCard.evaluate((element) => element.isConnected)).toBe(true);

    const eventId = 'milestone-gaming-ai-1997-deep-blue';
    const event = page.locator(`[data-event-id="${eventId}"]`);
    await event.evaluate((element) => {
        const rail = element.closest('.chrono-mobile-rail');
        const card = element.getBoundingClientRect();
        rail.scrollLeft += card.left - rail.getBoundingClientRect().left - 16;
    });
    await expect(event).toBeInViewport({ ratio: 0.8 });
    await expect(landscape.locator('.chrono-mobile-start')).not.toBeInViewport();

    await page.setViewportSize({ width: 390, height: 680 });
    await expect(page.locator('.chrono-mobile.is-mobile-portrait')).toBeVisible();
    await expect(gamesFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(event).toBeInViewport({ ratio: 0.6 });

    await page.setViewportSize({ width: 956, height: 440 });
    await expect(landscape).toBeVisible();
    await expect(event).toBeInViewport({ ratio: 0.8 });
    await event.tap();
    await expect(page).toHaveURL(new RegExp(`uiMode=detail&event=${eventId}`));
    await expect(returnButton).toBeHidden();
    await page.reload();
    await page.getByRole('button', { name: '返回', exact: true }).tap();
    await expect(page).toHaveURL(/\/index\.html\?storylineFilter=gaming-ai$/);
    await expect(gamesFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(event).toBeInViewport({ ratio: 0.8 });

    const allFilter = page.locator('[data-filter-id="all"]');
    await allFilter.tap();
    await expect(page).toHaveURL(/\/index\.html$/);
    const allAnchor = landscape.locator('.chrono-event-card').nth(12);
    await allAnchor.evaluate((element) => {
        const scroller = element.closest('.chrono-mobile-rail');
        scroller.scrollLeft += element.getBoundingClientRect().left - scroller.getBoundingClientRect().left - 18;
    });
    await expect(allAnchor).toBeInViewport({ ratio: 0.8 });
    await page.goForward();
    await expect(page).toHaveURL(new RegExp(`uiMode=detail&event=${eventId}`));
    await page.getByRole('button', { name: '返回', exact: true }).tap();
    await expect(page).toHaveURL(/\/index\.html$/);
    await expect(allFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(allAnchor).toBeInViewport({ ratio: 0.8 });
});

test('@desktop @mobile detail Back restores the previous filter and the logo opens all events', async ({ page }) => {
    await page.goto('/index.html?storyline=gaming-ai');
    const gamesFilter = page.locator('[data-filter-id="gaming-ai"]');
    const eventCard = page.locator('[data-event-id="milestone-gaming-ai-1997-deep-blue"]');
    await expect(gamesFilter).toHaveAttribute('aria-pressed', 'true');
    await eventCard.click();

    const storyLink = page.getByRole('link', { name: '查看AI 在棋牌与博弈论的演进' });
    await expect(storyLink).toHaveAttribute('href', /\/index\.html\?storylineFilter=gaming-ai$/);
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await expect(page).toHaveURL(/\/index\.html\?storyline=gaming-ai$/);
    await expect(gamesFilter).toHaveAttribute('aria-pressed', 'true');

    await page.goForward();
    await expect(storyLink).toBeVisible();
    await page.getByRole('link', { name: '返回首页' }).click();
    await expect(page).toHaveURL(/\/index\.html$/);
    await expect(page.locator('[data-filter-id="all"]')).toHaveAttribute('aria-pressed', 'true');
});

test('@desktop @mobile detail Story opens the filter for the displayed event variant', async ({ page, isMobile }) => {
    if (isMobile) await page.setViewportSize({ width: 520, height: 260 });
    await page.goto('/index.html?storylineFilter=gaming-ai&uiMode=detail&event=milestone-1997-deep-blue');
    const storyLink = page.getByRole('link', { name: '查看AI 顶尖成就图谱（BenchCouncil）' });
    if (isMobile) {
        const category = page.locator('.ui-detail-category');
        await expect(category).toHaveText('BenchCouncil AI100 成就');
        await expect(category).toBeVisible();
        await expect(page.locator('.ui-event-edge.is-prev')).toBeVisible();
        const { height } = await storyLink.boundingBox();
        await storyLink.tap({ position: { x: 2, y: height / 2 } });
    } else {
        await expect(
            page.locator('.stage-topbar').getByRole('link', { name: '查看AI 顶尖成就图谱（BenchCouncil）' })
        ).toBeVisible();
        await expect(page.locator('.ui-detail-category')).toBeHidden();
        await storyLink.click();
    }

    await expect(page).toHaveURL(/\/index\.html\?storylineFilter=bench-council-ai100$/);
    await expect(page.locator('[data-filter-id="bench-council-ai100"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-event-id="milestone-1997-deep-blue"]')).toBeVisible();
});

test('@mobile detail shows a single Story link when the category has the same name', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/index.html?uiMode=detail&event=milestone-humanistic-cycle-ancient-hephaestus-automata');
    const category = page.locator('.ui-detail-category');

    for (const [locale, name, action] of [
        ['zh', 'AI 的人文与情绪周期', '查看'],
        ['en', 'Humanistic & Emotional Cycles of AI', 'View ']
    ]) {
        await page.evaluate((nextLocale) => window.I18n.setLocale(nextLocale), locale);
        await expect(page).toHaveTitle('AI History Show');
        const storyLink = page.getByRole('link', { name: action + name });
        await expect(storyLink).toContainText(name);
        expect(await getStoryTextLayout(storyLink)).toEqual({ lines: 1, textFits: true, pageFits: true });
        await expect(category).toHaveAttribute('hidden', '');
        await expect(category).toBeHidden();
    }

    await page.getByRole('link', { name: 'View Humanistic & Emotional Cycles of AI' }).tap();
    await expect(page).toHaveURL(/\/index\.html\?storylineFilter=humanistic-cycle$/);
    await expect(page.locator('[data-filter-id="humanistic-cycle"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page).toHaveTitle('AI History Show');
});

test('@mobile a long detail Story wraps without clipping or overflowing the viewport', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/index.html?uiMode=detail&event=milestone-1956-dartmouth');
    await page.evaluate(() => window.I18n.setLocale('en'));
    const name = 'The Rise, Retreat, and Revival of Connectionism: Seventy Years of AI';
    const storyLink = page.getByRole('link', { name: `View ${name}` });
    await expect(storyLink).toHaveText(name);
    const layout = await getStoryTextLayout(storyLink);
    expect(layout.lines).toBeGreaterThan(1);
    expect(layout.textFits).toBe(true);
    expect(layout.pageFits).toBe(true);
});

test('@mobile a wrapped Chinese detail Story keeps its final two characters together', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/index.html?uiMode=detail&event=milestone-humanistic-cycle-ancient-hephaestus-automata');
    const storyLink = page.getByRole('link', { name: '查看AI 的人文与情绪周期' });
    await expect(storyLink).toBeVisible();
    await expect(page.locator('#storylineContext .no-orphan-tail')).toHaveText('周期');
    const suffix = storyLink.locator('.no-orphan-tail');
    await expect(suffix).toHaveText('周期');

    const [penultimateTop, finalTop] = await suffix.evaluate(async (element) => {
        await document.fonts.ready;
        const text = element.firstChild;
        const range = document.createRange();
        const measureCharacter = (offset) => {
            range.setStart(text, offset);
            range.setEnd(text, offset + 1);
            return range.getBoundingClientRect();
        };
        const finalIndex = text.length - 1;
        const link = element.closest('a');
        // Give the first line enough room for all but the last character.
        link.style.maxInlineSize = `${link.getBoundingClientRect().width - measureCharacter(finalIndex).width / 2}px`;
        return [measureCharacter(finalIndex - 1).top, measureCharacter(finalIndex).top];
    });

    expect(await getStoryTextLayout(storyLink)).toEqual({ lines: 2, textFits: true, pageFits: true });
    expect(finalTop).toBe(penultimateTop);
});

test('@mobile detail header uses localized labels when the shared view script is unavailable', async ({ page }) => {
    await page.route('**/shared/milestone-view.js', (route) => route.abort());
    await page.goto('/index.html?uiMode=detail&event=milestone-humanistic-cycle-ancient-hephaestus-automata');

    await expect(page.getByRole('link', { name: '查看AI 的人文与情绪周期' })).toBeVisible();
    await expect(page.locator('.ui-detail-category')).toBeHidden();
    await expect(page.locator('.ui-detail')).toBeVisible();
});
