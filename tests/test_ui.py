"""End-to-end UI scenario (Playwright): blocks, runs, drag and drop, storage,
versions, export/import, 1.x migration, environment, user mode, dark mode."""
import json, sys, os, re
from playwright.sync_api import sync_playwright, expect
from _common import BASE, OUT, launch
NER = json.dumps({"text": "pain in the lung", "entities": [{"text": "lung", "entity_type": "ANATOMY", "start": 12, "end": 16, "score": 0.9}]})
errors = []

def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond: errors.append(msg)

with sync_playwright() as p:
    browser = launch(p)
    ctx = browser.new_context(accept_downloads=True, viewport={'width': 1400, 'height': 2600})
    page = ctx.new_page()
    page.on('console', lambda m: m.type == 'error' and errors.append('console: ' + m.text))
    page.on('pageerror', lambda e: errors.append('pageerror: ' + str(e)))
    page.goto(BASE)
    page.wait_for_selector('#config-title')
    title0 = page.input_value('#config-title')
    check(title0.startswith('Config 20'), f'default title {title0!r}')
    check(page.inner_text('.version-chip').strip() == 'v1.0', 'version chip v1.0')
    check(page.inner_text('.sys-version').strip() == 'v2.0', 'system version v2.0')

    page.fill('#config-title', 'NER Facts Demo')
    # add blocks
    page.click('.add-bar >> text=Data source')
    page.click('.add-bar >> text=Agent')
    page.click('.add-bar >> text=Textual view')
    page.click('.add-bar >> text=Log view')
    blocks = page.locator('.block')
    check(blocks.count() == 4, 'four blocks in the stack')
    ds, ag, tv, lv = [blocks.nth(i) for i in range(4)]
    ds.locator('.block-title').fill('nerjson')
    ds.locator('textarea').first.fill(NER)
    check('{{nerjson}}' in ds.locator('.block-badge').inner_text(), 'data source placeholder badge')
    ag.locator('select').first.select_option('ner2prolog')
    ag.locator('textarea').first.fill('{{NERJSON}}')
    ag.locator('input[placeholder^="e.g. START"]').fill('START')
    ag.locator('input[placeholder^="Optional; empty"]').fill('FACTS')
    tv.locator('input[placeholder^="e.g. RESULT_TOPIC"]').fill('facts')

    # metadata on a block
    ag.locator('button[aria-label="Metadata"]').click()
    ag.locator('.block-meta textarea').fill('Converts NER JSON into Prolog facts.')
    # config description
    page.click('button[aria-label="Configuration description"]')
    page.fill('.config-meta textarea', 'Demo of the 2.0 features.')

    # run all
    page.click('button.run-all')
    expect(tv.locator('textarea.view-out')).to_have_value("entity(0, 'ANATOMY', 'lung', 12, 16, 0.9).", timeout=30000)
    check(ag.locator('.agent-status.done').count() == 1, 'agent status done after run all')
    check('EXECUTION COMPLETE' in lv.locator('textarea').input_value(), 'log view shows completion')

    # single agent run (play button)
    tv.locator('.seg >> text=Markdown').click()
    ag.locator('button[aria-label="Run this agent alone"]').click()
    expect(lv.locator('textarea')).to_have_value(re.compile(r'AGENT "Agent 1" COMPLETE ===', re.S), timeout=30000)
    log = lv.locator('textarea').input_value()
    check('Running agent "Agent 1" alone' in log and 'last message published on "START"' in log, 'single agent run logged with cached input')

    # drag the textual view beside the agent (right quarter of the agent row)
    def drag(src_block, target_block, fx, fy):
        h = src_block.locator('.drag-handle').bounding_box()
        t = target_block.bounding_box()
        page.mouse.move(h['x'] + h['width'] / 2, h['y'] + h['height'] / 2)
        page.mouse.down()
        page.mouse.move(h['x'] + 20, h['y'] + 20, steps=5)
        page.mouse.move(t['x'] + t['width'] * fx, t['y'] + t['height'] * fy, steps=15)
        page.mouse.up()
        page.wait_for_timeout(200)
    drag(tv, ag, 0.95, 0.5)
    rows = page.locator('.stack-row')
    check(rows.count() == 3 and rows.nth(1).locator('.block').count() == 2, f'textual view now beside agent (rows={rows.count()})')
    check('split' in (rows.nth(1).get_attribute('class') or ''), 'row marked split')
    # move the log view to the very top
    lv = page.locator('.block-view').filter(has=page.locator('.ti-terminal-2')).first
    drag(lv, page.locator('.block').first, 0.5, 0.1)
    check(page.locator('.stack-row').first.locator('.ti-terminal-2').count() == 1, 'log view moved to top row')
    page.screenshot(path=f'{OUT}/dev.png', full_page=True)

    # save + reload restores
    page.click('text=Save Config')
    page.reload()
    page.wait_for_selector('.block')
    check(page.input_value('#config-title') == 'NER Facts Demo', 'title restored after reload')
    check(page.locator('.stack-row.split').count() == 1, 'side-by-side layout restored')
    check(page.locator('.icon-btn.has-meta').count() >= 2, 'metadata dots restored (config + agent)')
    agent = page.locator('.block-agent')
    agent.locator('button[aria-label="Metadata"]').click()
    check(agent.locator('.block-meta textarea').input_value() == 'Converts NER JSON into Prolog facts.', 'agent description restored')
    check('entity(0' in page.locator('.block-view .markdown').inner_text(), 'view results restored (markdown mode kept)')
    first_id = page.evaluate("localStorage.getItem('pubsub-agents:current')")

    # stale stored copy (e.g. written by another tab): the version must come from memory
    page.evaluate(f"""(() => {{ const k = 'pubsub-agents:config:{first_id}';
        const d = JSON.parse(localStorage.getItem(k)); d.title = 'STALE'; localStorage.setItem(k, JSON.stringify(d)); }})()""")
    # new version
    page.click('text=New version')
    check(page.input_value('.modal-card input.inp') == '1.1', 'suggested version 1.1')
    page.click('text=Create version')
    check(page.inner_text('.version-chip').strip() == 'v1.1', 'now on v1.1')
    second_id = page.evaluate("localStorage.getItem('pubsub-agents:current')")
    old = page.evaluate(f"JSON.parse(localStorage.getItem('pubsub-agents:config:{first_id}'))")
    new = page.evaluate(f"JSON.parse(localStorage.getItem('pubsub-agents:config:{second_id}'))")
    check(first_id != second_id and old['nextVersion'] == second_id and new['previousVersion'] == first_id and old['version'] == '1.0', 'version links and ids')
    check(old['title'] == 'NER Facts Demo', f"stored previous version is the in-memory one (title {old['title']!r})")

    # export single + package
    page.click('text=Export Config')
    with page.expect_download() as d:
        page.click('.modal-actions >> text=Export')
    check(d.value.suggested_filename == 'NER Facts Demo_v1.1.json', f'export filename {d.value.suggested_filename!r}')
    exported = json.load(open(d.value.path()))
    check(exported['id'] == second_id and exported['systemVersion'] == '2.0' and 'results' not in exported, 'exported config has id, systemVersion, no results')
    page.click('text=Export Config')
    page.click('text=Version package')
    page.click('text=Include results')
    with page.expect_download() as d:
        page.click('.modal-actions >> text=Export')
    pkg = json.load(open(d.value.path()))
    check(list(pkg.keys()) == ['versions'] and list(pkg['versions'].keys()) == ['1.0', '1.1'], f'package keys {list(pkg["versions"].keys())}')
    check('results' in pkg['versions']['1.0'], 'package includes results when asked')
    open(f'{OUT}/package.json', 'w').write(json.dumps(pkg))

    # load dialog
    page.click('text=Load Config')
    check(page.locator('.lib-table tbody tr').count() == 1, 'load list hides earlier versions')
    page.click('text=Show earlier versions')
    check(page.locator('.lib-table tbody tr').count() == 2, 'load list shows both versions')
    page.locator('.lib-table tbody tr', has_text='v1.0').locator('text=Open').click()
    check(page.inner_text('.version-chip').strip() == 'v1.0', 'opened v1.0 from storage')

    # new config
    page.click('text=New Config')
    check(page.locator('.block').count() == 0 and page.inner_text('.version-chip').strip() == 'v1.0', 'new empty config')

    # import legacy 1.x config
    legacy = {"version": "1.0", "dataSources": [{"label": "Schema", "content": "s"}],
              "agents": [{"title": "Old", "prompt": "Q: {input} S: {schema} J: {\"a\": 1}", "model": "PROLOG",
                          "factsRules": "f({input}).", "query": "f(X).", "subscribeTopic": "START"}],
              "views": [{"type": "textual", "title": "T", "subscribeTopic": "x"}]}
    path = f'{OUT}/legacy-pipeline.json'; json.dump(legacy, open(path, 'w'))
    page.set_input_files('input[type=file][hidden]', path)
    page.wait_for_timeout(300)
    check(page.input_value('#config-title') == 'legacy-pipeline', 'legacy import title from file name')
    agent = page.locator('.block-agent')
    check(agent.locator('select').first.input_value() == 'prolog', 'legacy PROLOG model became kind prolog')
    check(agent.locator('textarea').first.input_value() == 'f({{input}}).', 'legacy facts placeholders converted')

    # import version package -> opens latest
    page.set_input_files('input[type=file][hidden]', f'{OUT}/package.json')
    check(page.locator('.ask-backdrop').count() == 1, 'in-page confirmation instead of window.confirm')
    page.click('.ask-backdrop >> text=Cancel')
    check(page.locator('.ask-backdrop').count() == 0 and page.inner_text('.version-chip').strip() == 'v1.0', 'cancel keeps current config')
    page.set_input_files('input[type=file][hidden]', f'{OUT}/package.json')
    page.click('.ask-backdrop >> button:has-text("Replace")')
    page.wait_for_timeout(300)
    check(page.inner_text('.version-chip').strip() == 'v1.1' and page.input_value('#config-title') == 'NER Facts Demo', 'package import opens latest version')

    # environment: add an external model
    page.click('button[aria-label="Environment configuration"]')
    check(page.locator('.modal-card.wide tbody tr').count() == 5, 'original model set of 5')
    page.click('text=Add model')
    row = page.locator('.modal-card.wide tbody tr').last
    row.locator('input.code').fill('llama-3.3-70b-versatile')
    row.locator('select').nth(1).select_option('external')
    check(row.locator('select').nth(2).input_value() == 'groq', 'external model gets a provider')
    page.screenshot(path=f'{OUT}/env.png')
    page.click('.modal-close')
    page.click('.add-bar >> text=Agent')
    opts = page.locator('.block-agent').last.locator('select').nth(1).locator('option').all_inner_texts()
    check(any('llama-3.3-70b-versatile · Groq' in o for o in opts), 'external model offered to agents')
    page.locator('.block-agent').last.locator('select').nth(1).select_option('groq:llama-3.3-70b-versatile')
    page.locator('.block-agent').last.locator('button[aria-label="Run this agent alone"]').click()
    expect(page.locator('.block-agent').last.locator('.block-error')).to_contain_text('No API key for Groq', timeout=20000)
    check(True, 'external model without key reports a clear error')
    check(page.evaluate("JSON.parse(localStorage.getItem('pubsub-agents:env')).models.length") == 6, 'env stored in local storage')

    # LLM agent: temperature (dev mode only) and a foldable system prompt
    llm = page.locator('.block-agent').last
    check(llm.locator('.temp-field input').input_value() == '0.1', 'LLM agent: default temperature 0.1')
    check(llm.locator('.system-field textarea').count() == 0 and 'empty' in llm.locator('.system-field .fold-note').inner_text(),
          'system prompt folded and empty by default')
    llm.locator('.temp-field input').fill('0.7')
    llm.locator('.system-field .fold-toggle').click()
    llm.locator('.system-field textarea').fill('Be brief about {{input}}')
    run_btn = llm.locator('button[aria-label="Run this agent alone"]')
    with page.expect_request(lambda r: r.url.endswith('/execute/agent')) as req:
        run_btn.click()
    sent = req.value.post_data_json['agent']
    check(sent['system_prompt'] == 'Be brief about {{input}}' and sent['temperature'] == 0.7,
          f"run request carries system prompt and temperature ({sent.get('system_prompt')!r}, {sent.get('temperature')!r})")
    expect(run_btn).to_be_enabled(timeout=20000)
    page.click('text=Save Config')

    def user_view():
        up = ctx.new_page(); up.goto(BASE + '?mode=user'); up.wait_for_selector('.block')
        agent = up.locator('.block-agent').last
        seen = (agent.locator('.system-field textarea').count(), agent.locator('.fold-toggle').count(),
                agent.locator('.temp-field').count())
        up.close()
        return seen
    check(user_view() == (1, 0, 0), 'user mode: open system prompt shown (no fold button), no temperature')
    llm.locator('.system-field .fold-toggle').click()
    check('hidden in user mode' in llm.locator('.system-field .fold-note').inner_text(), 'folded system prompt: hidden in user mode note')
    page.click('text=Save Config')
    check(user_view() == (0, 0, 0), 'user mode: folded system prompt hidden')

    # delete a block through the in-page confirmation
    n = page.locator('.block').count()
    page.locator('.block-agent').last.locator('button[title="Delete block"]').click()
    page.keyboard.press('Escape')
    check(page.locator('.block').count() == n and page.locator('.ask-backdrop').count() == 0, 'Escape cancels block deletion')
    page.locator('.block-agent').last.locator('button[title="Delete block"]').click()
    page.click('.ask-backdrop >> button:has-text("Delete")')
    check(page.locator('.block').count() == n - 1, 'block deleted after confirmation')
    page.click('text=Save Config')

    # dev mode shows the Raw/Markdown switch
    check(page.locator('.block-view .seg >> text=Markdown').count() == 1, 'dev mode: Raw/Markdown switch shown')
    # user mode
    page.goto(BASE + '?mode=user')
    page.wait_for_selector('.block')
    check(page.locator('.block-view >> text=Markdown').count() == 0 and page.locator('.block-view .seg >> text=Raw').count() == 0, 'user mode: no Raw/Markdown switch')
    check(page.locator('.block-view .markdown').count() == 1, 'user mode: textual view rendered in the chosen Markdown mode')
    # final mode (1.x name)
    page.goto(BASE + '?mode=final')
    page.wait_for_selector('.block')
    check(page.locator('.drag-handle').count() == 0 and page.locator('.add-bar').count() == 0, 'final mode: no drag handles / add bar')
    check(page.locator('button[aria-label="Run this agent alone"]').count() >= 1, 'final mode: play buttons visible')
    check(page.locator('button[aria-label="Metadata"]').count() == page.locator('.block').count(), 'final mode: metadata icons on every block')
    check(page.locator('button[aria-label="Environment configuration"]').count() == 0, 'final mode: no environment screen')
    page.screenshot(path=f'{OUT}/final.png', full_page=True)

    # dark mode screenshot
    dark = browser.new_context(color_scheme='dark', viewport={'width': 1400, 'height': 900})
    dp = dark.new_page(); dp.goto(BASE); dp.wait_for_selector('#config-title'); dp.wait_for_timeout(500)
    dp.screenshot(path=f'{OUT}/dark.png', full_page=True)
    browser.close()

print('\nERRORS:' if errors else '\nALL UI CHECKS PASSED', *errors, sep='\n')
sys.exit(1 if errors else 0)
