"""Save/Load in the Mundorum platform database, with two users (on demand).

Needs a running platform with this app behind /agents/ (see tests/README.md,
"Platform test") and two signed-in users' tokens:

  PLATFORM_URL=http://localhost:8765 PLATFORM_TOKENS=tokens.json python test_platform.py

tokens.json: {"ann": "<token>", "bob": "<token>"}, two users without the
manager role. The test deletes every configuration it can see for both.
"""
import json
import os
import re
import sys
import urllib.request

from playwright.sync_api import sync_playwright, expect
from _common import OUT, launch

BASE = os.environ.get('PLATFORM_URL', 'http://localhost:8765').rstrip('/')
TOKENS = json.load(open(os.environ['PLATFORM_TOKENS']))
API = f'{BASE}/agents/api/configs/'
errors = []


def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond:
        errors.append(msg)


def call(user, path='', method='GET', body=None):
    request = urllib.request.Request(API + path, method=method, data=json.dumps(body).encode() if body else None,
                                     headers={'Authorization': f'Token {TOKENS[user]}', 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(request) as response:
            return response.status, json.loads(response.read() or b'{}')
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b'{}')


def configs(user):
    return call(user)[1]['configs']


def clean():
    for user in TOKENS:
        for c in configs(user):
            if c['mine']:
                call(user, f"{c['id']}/", 'DELETE')


def open_as(browser, user):
    ctx = browser.new_context(viewport={'width': 1300, 'height': 1000})
    page = ctx.new_page()
    page.on('pageerror', lambda e: errors.append(f'pageerror ({user}): {e}'))
    page.goto(f'{BASE}/agents/?auth_token={TOKENS[user]}')
    page.wait_for_selector('#config-title')
    return ctx, page


def toast(page, text):
    expect(page.locator('.toast', has_text=text).last).to_be_visible(timeout=10000)


def show_description(page):
    if not page.locator('.config-meta').count():
        page.click('button[aria-label="Configuration description"]')


def set_description(page, text):
    show_description(page)
    page.fill('.config-meta textarea', text)


def load_dialog(page, tab='Mine'):
    page.click('text=Load Config')
    page.wait_for_selector('.lib-head')
    page.click(f'.lib-head .seg >> text={tab}')


clean()
with sync_playwright() as p:
    browser = launch(p)

    # ann saves a configuration: it reaches the platform, private
    ann_ctx, ann = open_as(browser, 'ann')
    ann.fill('#config-title', 'Shared pipeline')
    ann.click('.add-bar >> text=Data source')
    set_description(ann, 'first')
    ann.click('text=Save Config')
    toast(ann, 'to the platform')
    mine = configs('ann')
    check(len(mine) == 1 and mine[0]['title'] == 'Shared pipeline' and not mine[0]['isPublic'] and mine[0]['revision'] == 1,
          'Save Config stores it on the platform, private, revision 1')
    cid = mine[0]['id']
    check(not [c for c in configs('bob') if c['id'] == cid], 'a private configuration is invisible to others')

    # autosave (here: before the Load dialog opens) goes there too, shortly after
    set_description(ann, 'second')
    ann.click('text=Load Config')
    ann.click('.modal-close')
    ann.wait_for_timeout(3000)   # the send is debounced
    stored = call('ann', f'{cid}/')[1]
    check(stored['document']['description'] == 'second' and stored['config']['revision'] == 2, 'autosave updates the platform copy')

    # ann shares it from the Load dialog
    load_dialog(ann, 'Mine')
    row = ann.locator('.lib-table tbody tr', has_text='Shared pipeline')
    row.locator('input.toggle').check()
    toast(ann, 'shared with every user')
    check(call('ann', f'{cid}/')[1]['config']['isPublic'], 'the share toggle makes it public')
    ann.click('.modal-close')

    # bob sees it under Shared, opens it read-only
    bob_ctx, bob = open_as(browser, 'bob')
    load_dialog(bob, 'Shared with everyone')
    row = bob.locator('.lib-table tbody tr', has_text='Shared pipeline')
    check(row.count() == 1 and 'Ann' in row.inner_text(), 'bob sees it under Shared, with its owner')
    check(row.locator('.lib-del').count() == 0, 'no delete button on someone else\'s configuration')
    row.locator('text=Open').click()
    expect(bob.locator('.shared-chip')).to_contain_text('Shared by Ann')
    check(bob.locator('text=Save as my copy').count() == 1 and bob.locator('text=Save Config').count() == 0,
          'opened read-only: Save becomes Save as my copy')

    # bob's changes stay in his browser until he saves his own copy
    set_description(bob, 'bob was here')
    bob.click('text=Load Config')
    bob.click('.modal-close')
    bob.wait_for_timeout(2500)
    check(call('ann', f'{cid}/')[1]['document']['description'] == 'second', "bob's autosave does not touch ann's copy")
    bob.click('text=Save as my copy')
    toast(bob, 'Saved as your own copy')
    bobs = [c for c in configs('bob') if c['mine']]
    check(len(bobs) == 1 and bobs[0]['previousVersion'] == cid and bobs[0]['version'] == '1.1',
          "bob's copy: his own, v1.1, linked to ann's")
    check(bob.locator('.shared-chip').count() == 0 and bob.locator('text=Save Config').count() == 1, 'the copy is editable')
    check(call('bob', f"{bobs[0]['id']}/")[1]['document']['description'] == 'bob was here', 'the copy keeps his changes')
    original = call('ann', f'{cid}/')[1]
    check(original['config']['revision'] == 2 and original['document']['nextVersion'] is None, "ann's original is unchanged")

    # conflict: ann changes it in another browser, then saves here
    other_ctx, other = open_as(browser, 'ann')
    load_dialog(other, 'Mine')
    other.locator('.lib-table tbody tr', has_text='Shared pipeline').locator('text=Open').click()
    expect(other.locator('#config-title')).to_have_value('Shared pipeline')
    show_description(other)
    check(other.input_value('.config-meta textarea') == 'second', "ann's second browser loads it from the platform")
    set_description(other, 'from the other browser')
    other.click('text=Save Config')
    toast(other, 'to the platform')
    set_description(ann, 'from the first browser')
    ann.click('text=Save Config')
    expect(ann.locator('.ask-msg')).to_contain_text('was changed on the platform', timeout=10000)
    ann.click('text=Load the stored copy')
    toast(ann, 'Loaded the stored copy')
    ann.wait_for_selector('.ask-msg', state='detached')
    show_description(ann)
    expect(ann.locator('.config-meta textarea')).to_have_value('from the other browser')
    check(call('ann', f'{cid}/')[1]['config']['revision'] == 3, 'Load the stored copy: the other change wins, nothing overwritten')

    set_description(other, 'other again')
    other.click('text=Save Config')
    toast(other, 'to the platform')
    set_description(ann, 'mine as a version')
    ann.click('text=Save Config')
    expect(ann.locator('.ask-msg')).to_contain_text('was changed on the platform', timeout=10000)
    ann.click('text=Keep mine as a new version')
    toast(ann, 'Your changes are now v1.1')
    for _ in range(20):   # the new version is sent after the answer
        anns = {c['version']: c for c in configs('ann') if c['mine']}
        if len(anns) > 1:
            break
        ann.wait_for_timeout(500)
    check(set(anns) == {'1.0', '1.1'} and anns['1.1']['previousVersion'] == cid,
          f'Keep mine: a new version linked to the stored one (versions: {sorted(anns)})')
    check(call('ann', f'{cid}/')[1]['document']['description'] == 'other again', 'Keep mine: the stored copy stays as the other browser left it')
    other_ctx.close()

    # a save that cannot reach the platform stays pending and goes at the next visit
    bob.route('**/api/configs/*/', lambda route: route.abort() if route.request.method == 'PUT' else route.continue_())
    set_description(bob, 'offline edit')
    bob.click('text=Save Config')
    toast(bob, 'not yet on the platform')
    check(bob.locator('.saved-note').inner_text() == 'Not on the platform yet', 'the saved note shows it is not sent')
    bob.unroute('**/api/configs/*/')
    bob.reload()
    bob.wait_for_selector('#config-title')
    bob.wait_for_timeout(1500)
    check(call('bob', f"{bobs[0]['id']}/")[1]['document']['description'] == 'offline edit', 'sent at the next visit')

    # a save stored by the platform whose answer never arrived: at the next
    # visit the content is the same, so it is adopted without asking
    def lost_answer(route):
        if route.request.method != 'PUT':
            return route.continue_()
        route.fetch()
        route.abort()
    bob.route('**/api/configs/*/', lost_answer)
    set_description(bob, 'answer lost')
    bob.click('text=Save Config')
    toast(bob, 'not yet on the platform')
    revision = call('bob', f"{bobs[0]['id']}/")[1]['config']['revision']
    bob.unroute('**/api/configs/*/')
    bob.reload()
    bob.wait_for_selector('#config-title')
    bob.wait_for_timeout(1500)
    check(bob.locator('.ask-msg').count() == 0 and call('bob', f"{bobs[0]['id']}/")[1]['config']['revision'] == revision,
          'a save whose answer was lost is recognised at the next visit, without asking')
    check(bob.locator('.saved-note').count() == 0 or 'Not on the platform' not in bob.locator('.saved-note').inner_text(),
          'and it is no longer pending')

    # configurations kept only in this browser can be sent to the platform
    legacy = call('bob', f"{bobs[0]['id']}/")[1]['document']
    legacy = {**legacy, 'id': 'legacylocalonly0001', 'title': 'Old local one', 'previousVersion': None, 'nextVersion': None}
    bob.evaluate("doc => localStorage.setItem('pubsub-agents:config:' + doc.id, JSON.stringify(doc))", legacy)
    load_dialog(bob, 'Mine')
    expect(bob.locator('.upload-box')).to_contain_text('1 configuration(s) are only in this browser')
    bob.click('.upload-box button')
    toast(bob, 'Sent 1 configuration(s)')
    check(any(c['id'] == 'legacylocalonly0001' for c in configs('bob')), 'the local-only configuration is on the platform')

    # delete from the platform
    row = bob.locator('.lib-table tbody tr', has_text='Old local one')
    row.locator('.lib-del').click()
    expect(bob.locator('.ask-msg')).to_contain_text('from the platform')
    bob.click('.ask-backdrop .tb-btn.danger')
    expect(row).to_have_count(0)
    check(call('bob', 'legacylocalonly0001/')[0] == 404, 'deleted from the platform')
    bob.screenshot(path=f'{OUT}/platform-load.png')
    bob.click('.modal-close')

    # ann unshares: bob loses it at his next list
    load_dialog(ann, 'Mine')
    ann.locator('.lib-table tbody tr', has_text='Shared pipeline').filter(has_text='v1.0').locator('input.toggle').uncheck()
    toast(ann, 'private again')
    load_dialog(bob, 'Shared with everyone')
    expect(bob.locator('.lib-table tbody tr', has_text='Shared pipeline')).to_have_count(0)
    check(True, 'unshared: gone from the Shared tab')
    browser.close()

clean()
print('\nERRORS:' if errors else '\nALL PLATFORM CHECKS PASSED', *errors, sep='\n')
sys.exit(1 if errors else 0)
