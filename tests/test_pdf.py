"""PDF data source (Playwright): add the block, convert files through /extract,
show and remove documents, send them with a run, keep them in storage,
upload in User Mode."""
import json, sys
from playwright.sync_api import sync_playwright, expect
from _common import BASE, OUT, launch, make_pdf
errors = []

def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond: errors.append(msg)

pdf_path = f'{OUT}/case-report.pdf'
open(pdf_path, 'wb').write(make_pdf([['Patient reports chest pain.'], ['Second page.']]))
txt_path = f'{OUT}/notes.txt'
open(txt_path, 'w').write('Follow-up notes.')
csv_path = f'{OUT}/table.csv'
open(csv_path, 'w').write('a,b\n1,2\n')

with sync_playwright() as p:
    browser = launch(p)
    page = browser.new_context(viewport={'width': 1400, 'height': 1600}).new_page()
    page.on('pageerror', lambda e: errors.append('pageerror: ' + str(e)))
    page.goto(BASE)
    page.wait_for_selector('#config-title')
    page.fill('#config-title', 'PDF Demo')

    page.click('.add-bar >> text=PDF')
    ds = page.locator('.block-datasource').first
    check(ds.locator('.block-title').input_value() == 'Doc1', 'PDF source default label Doc1')
    check(ds.locator('.ti-file-type-pdf').count() >= 1, 'PDF source icon')
    check(ds.locator('select').first.input_value() == 'pdf', 'kind select shows PDF documents')
    check('{{Doc1}}' in ds.locator('.doc-empty').inner_text(), 'empty state names the placeholder')
    check(ds.locator('text=Subscribe topic').count() == 0 and ds.locator('text=Upload file (appended)').count() == 0,
          'no topics or append upload for a PDF source')

    # convert two files at once
    ds.locator('input.doc-input').set_input_files([pdf_path, txt_path])
    expect(ds.locator('.doc-item')).to_have_count(2, timeout=30000)
    expect(ds.locator('button[aria-label="Add documents"]')).to_be_enabled(timeout=30000)
    rows = ds.locator('.doc-row')
    check('case-report.pdf' in rows.nth(0).inner_text() and '2 pages' in rows.nth(0).inner_text(), 'PDF listed with page count')
    check('notes.txt' in rows.nth(1).inner_text() and '2 words' in rows.nth(1).inner_text(), 'TXT listed with word count')

    # the extracted text can be inspected
    rows.nth(0).locator('button[aria-label="Show extracted text"]').click()
    text = ds.locator('textarea[aria-label="Extracted text"]').input_value()
    check('chest pain' in text and 'Second page.' in text, 'extracted text shown')

    # an unsupported file is refused with a message and adds nothing
    ds.locator('input.doc-input').set_input_files(csv_path)
    expect(page.locator('.toast.error')).to_contain_text('Only PDF and TXT', timeout=30000)
    check(ds.locator('.doc-item').count() == 2, 'unsupported file not added')

    # the run request carries the documents (name + text)
    page.click('.add-bar >> text=Agent')
    ag = page.locator('.block-agent').first
    ag.locator('select').first.select_option('ner2prolog')
    ag.locator('textarea').first.fill('{{Doc1}}')
    ag.locator('input[placeholder^="e.g. START"]').fill('START')
    with page.expect_request(lambda r: r.url.endswith('/execute') and r.method == 'POST') as req:
        page.click('button.run-all')
    body = json.loads(req.value.post_data)
    pdf_req = next(d for d in body['data_sources'] if d['label'] == 'Doc1')
    check(pdf_req['type'] == 'pdf' and [d['name'] for d in pdf_req['documents']] == ['case-report.pdf', 'notes.txt']
          and 'chest pain' in pdf_req['documents'][0]['text'] and set(pdf_req['documents'][0]) == {'name', 'text'},
          'run request sends the documents')
    page.wait_for_selector('.agent-status:not(.running)', timeout=30000)

    # stored with the config, restored after reload
    page.click('text=Save Config')
    stored = page.evaluate("JSON.parse(localStorage.getItem('pubsub-agents:config:' + localStorage.getItem('pubsub-agents:current')))")
    sds = [b for row in stored['stack'] for b in row if b['type'] == 'datasource'][0]
    check(sds['kind'] == 'pdf' and len(sds['documents']) == 2 and sds['documents'][0]['pages'] == 2, 'documents stored in the config')
    page.reload()
    page.wait_for_selector('.block')
    ds = page.locator('.block-datasource').first
    check(ds.locator('.doc-item').count() == 2, 'documents restored after reload')

    # re-uploading a file with the same name replaces it
    open(txt_path, 'w').write('Updated follow-up notes here.')
    ds.locator('input.doc-input').set_input_files(txt_path)
    expect(ds.locator('.doc-row').nth(1)).to_contain_text('4 words', timeout=30000)
    check(ds.locator('.doc-item').count() == 2, 'same name replaces the document')

    # remove a document through the in-page confirmation
    ds.locator('.doc-row').nth(1).locator('button[aria-label="Remove document"]').click()
    page.click('.ask-backdrop >> button:has-text("Remove")')
    check(ds.locator('.doc-item').count() == 1, 'document removed')
    page.click('text=Save Config')
    page.screenshot(path=f'{OUT}/pdf.png', full_page=True)

    # User Mode: documents can still be added; options stay hidden
    page.goto(BASE + '?mode=user')
    page.wait_for_selector('.block')
    ds = page.locator('.block-datasource').first
    check(ds.locator('select').count() == 0, 'user mode: no kind select')
    ds.locator('input.doc-input').set_input_files(txt_path)
    expect(ds.locator('.doc-item')).to_have_count(2, timeout=30000)
    check(True, 'user mode: documents can be added')
    browser.close()

print('\nERRORS:' if errors else '\nALL PDF CHECKS PASSED', *errors, sep='\n')
sys.exit(1 if errors else 0)
