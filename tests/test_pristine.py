"""An untouched New Config is never autosaved; Save Config still stores it."""
import os, json, sys
from playwright.sync_api import sync_playwright
from _common import BASE, OUT, launch
errors = []
def check(c, m):
    print(('PASS ' if c else 'FAIL ') + m)
    if not c: errors.append(m)
stored = lambda pg: pg.evaluate("Object.keys(localStorage).filter(k => k.includes(':config:')).length")
current = lambda pg: pg.evaluate("localStorage.getItem('pubsub-agents:current')")
with sync_playwright() as p:
    b = launch(p)
    pg = b.new_page()
    pg.on('pageerror', lambda e: errors.append(str(e)))
    pg.goto(BASE); pg.wait_for_selector('#config-title')
    check(stored(pg) == 0, 'startup: empty default config not stored')
    check(pg.locator('.saved-note').inner_text() == 'Not saved', 'startup: "Not saved" note')
    check(pg.locator('button:has-text("New version")').is_disabled(), 'startup: New version disabled')
    pg.evaluate("window.dispatchEvent(new Event('pagehide')); window.dispatchEvent(new Event('beforeunload'))")
    pg.reload(); pg.wait_for_selector('#config-title')
    check(stored(pg) == 0, 'leaving/reloading: still nothing stored')
    # a change makes it a real config: saved when leaving
    pg.fill('#config-title', 'Real one')
    check(not pg.locator('button:has-text("New version")').is_disabled(), 'after a change: New version enabled')
    pg.reload(); pg.wait_for_selector('#config-title')
    check(stored(pg) == 1 and pg.input_value('#config-title') == 'Real one', 'changed config autosaved on leaving and reopened')
    real_id = current(pg)
    # New Config: the previous one is kept, the new empty one is not stored
    pg.click('text=New Config')
    check(stored(pg) == 1 and current(pg) == real_id, 'New Config: empty one not stored, current still the saved one')
    pg.click('text=Load Config'); pg.click('.modal-close')
    check(stored(pg) == 1, 'opening Load Config does not store the empty one')
    pg.reload(); pg.wait_for_selector('#config-title')
    check(pg.input_value('#config-title') == 'Real one', 'reload after an untouched New Config reopens the last saved config')
    # import while an empty one is open
    pg.click('text=New Config')
    doc = {"id": "a"*32, "systemVersion": "2.0", "title": "Imported", "version": "1.0", "stack": []}
    imp = os.path.join(OUT, 'imp.json')
    open(imp, 'w').write(json.dumps(doc))
    pg.set_input_files('input[type=file][hidden]', imp); pg.wait_for_timeout(300)
    check(stored(pg) == 2 and pg.input_value('#config-title') == 'Imported', 'import: imported saved, empty one not')
    # manual save stores an empty config
    pg.click('text=New Config')
    pg.click('text=Save Config')
    check(stored(pg) == 3, 'Save Config stores an empty config on request')
    check(not pg.locator('button:has-text("New version")').is_disabled() and pg.locator('.saved-note').inner_text().startswith('Saved'), 'after manual save: version allowed, Saved note')
    b.close()
print('\nERRORS:' if errors else '\nALL PRISTINE CHECKS PASSED', *errors, sep='\n')
sys.exit(1 if errors else 0)
