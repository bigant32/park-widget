import json
from playwright.sync_api import sync_playwright

ONCALL = "w.task={interactionId:'%s', ani:'+13525550110', callAssociatedData:{ParkRole:{value:'oncall'}}}"
results = []
def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("PASS " if ok else "FAIL ") + name + (" | " + detail if detail else ""))

def txtof(pg):
    return pg.evaluate("w.shadowRoot.querySelector('.w').innerText")

def since(pg, n):
    return pg.evaluate("calls")[n:]

with sync_playwright() as pw:
    b = pw.chromium.launch(); pg = b.new_page(viewport={"width": 600, "height": 700})
    errs = []; pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto("http://localhost:8098/test/index.html"); pg.wait_for_timeout(800)
    w = pg.locator("#w")

    # A. park
    w.locator("#note").fill("Jane Sample - chest pain"); w.locator("button[data-park]").click(); pg.wait_for_timeout(500)
    c = pg.evaluate("calls")
    cad = [x for x in c if x[0] == "cad"][0][1]["data"]["attributes"]
    bt = [x for x in c if x[0] == "blindTransferV2"][0][1]
    check("A park writes CAD", cad == {"ParkKey": "int-pat-1", "ParkAgentId": "agent-1", "ParkRole": "patient"}, json.dumps(cad))
    check("A park transfers to EP", bt["data"] == {"to": "ep-park-hold", "destinationType": "entryPoint"})

    # B. shared list + retrieve
    pg.evaluate("w.task=null"); pg.wait_for_timeout(6200)
    txt = txtof(pg)
    check("B shared list shows both parks", "PARKED CALLS (ALL OPERATORS)" in txt and "Jane Sample" in txt and "+13525550177" in txt and "+13525550000" not in txt and "+13525550001" not in txt)
    check("B marks owner", "parked by you" in txt and "parked by another operator" in txt)
    n = len(pg.evaluate("calls")); w.locator('button[data-retrieve="int-pat-9"]').click(); pg.wait_for_timeout(600)
    a = [x for x in since(pg, n) if x[0] == "fetch" and "assign" in x[1]]
    check("B retrieve calls assign with desktop token", a and a[0][1] == "POST /v1/tasks/int-pat-9/assign" and a[0][2] == "Bearer tok-desktop", json.dumps(a))
    pg.screenshot(path="1-list.png")

    # C. conference patient, automatic merge, then connect and leave
    pg.evaluate(ONCALL % "int-oc-1"); pg.wait_for_timeout(500)
    n = len(pg.evaluate("calls"))
    w.locator('button[data-conf="int-pat-1"]').click(); pg.wait_for_timeout(1200)
    pg.screenshot(path="2-waiting.png")
    pg.wait_for_timeout(3500)
    s = since(pg, n)
    cad = [x[1]["data"]["attributes"] for x in s if x[0] == "cad"]
    check("C writes ParkJoin/ParkJoinTo", cad and cad[0] == {"ParkJoin": "int-pat-1", "ParkJoinTo": "10031"}, json.dumps(cad))
    flow = [x for x in s if x[0] == "flow-blindTransfer"]
    check("C (sim) flow sends patient to the operator's extension", flow and flow[0][1] == "10031")
    ans = [x for x in s if x[0] == "fetch" and x[1].endswith("/answer")]
    check("C answers the patient's call with the calling token", ans and ans[0][3] == {"callId": "c-pat"} and ans[0][2] == "Bearer tok-calling", json.dumps(ans))
    conf = [x for x in s if x[0] == "fetch" and x[1].endswith("/conference")]
    check("C starts the conference with both legs", conf and conf[0][3] == {"callIds": ["c-oncall", "c-pat"]}, json.dumps(conf))
    txt = txtof(pg)
    check("C shows three-way call + End warning", "Three-way call" in txt and "Connect them and leave" in txt and "don't press End" in txt)
    pg.screenshot(path="3-merged.png")
    n = len(pg.evaluate("calls")); w.locator("button[data-leave]").click(); pg.wait_for_timeout(600)
    tr = [x for x in since(pg, n) if x[0] == "fetch" and x[1].endswith("/transfer")]
    check("C leave uses transfer with both legs", tr and tr[0][3] == {"callId1": "c-oncall", "callId2": "c-pat"}, json.dumps(tr))
    check("C leave message", "You're off the call" in txtof(pg))
    pg.screenshot(path="4-left.png")

    # D. send on-call (transfer, no conference)
    pg.evaluate("w.task=null; wxc.items=[{id:'c-oncall2', personality:'terminator', state:'connected', remoteParty:{number:'+13525550111'}}]; wxc.nextPatient={id:'c-pat2', number:'+18005551234'}")
    pg.wait_for_timeout(300); pg.evaluate(ONCALL % "int-oc-2"); pg.wait_for_timeout(400)
    n = len(pg.evaluate("calls")); w.locator('button[data-send="int-pat-9"]').click(); pg.wait_for_timeout(4800)
    s = since(pg, n)
    conf = [x for x in s if x[0] == "fetch" and x[1].endswith("/conference")]
    tr = [x for x in s if x[0] == "fetch" and x[1].endswith("/transfer")]
    check("D send on-call transfers, no conference", not conf and tr and tr[0][3] == {"callId1": "c-oncall2", "callId2": "c-pat2"}, json.dumps(tr))
    check("D other operator's park works (ParkJoin = int-pat-9)", [x for x in s if x[0] == "cad"][0][1]["data"]["attributes"]["ParkJoin"] == "int-pat-9")

    # E. answer API refused -> operator answers on the phone -> merge still runs
    pg.evaluate("w.task=null; wxc.items=[{id:'c-oncall3', personality:'terminator', state:'connected', remoteParty:{number:'+13525550112'}}]; wxc.nextPatient={id:'c-pat3', number:'+13525550142'}; wxc.answerFail=true")
    pg.wait_for_timeout(300); pg.evaluate(ONCALL % "int-oc-3"); pg.wait_for_timeout(400)
    n = len(pg.evaluate("calls")); w.locator('button[data-conf="int-pat-1"]').click(); pg.wait_for_timeout(3600)
    check("E tells operator to answer on the phone", "Answer the incoming call on your phone" in txtof(pg))
    pg.screenshot(path="5-answer-refused.png")
    pg.evaluate("wxc.items.forEach(c=>{ if(c.id==='c-pat3') c.state='connected'; else c.state='held'; })"); pg.wait_for_timeout(1600)
    conf = [x for x in since(pg, n) if x[0] == "fetch" and x[1].endswith("/conference")]
    check("E merges once the operator answers", conf and conf[0][3] == {"callIds": ["c-oncall3", "c-pat3"]})

    # F. conference API fails -> manual steps
    pg.evaluate("w.task=null; wxc.items=[{id:'c-oncall4', personality:'terminator', state:'connected', remoteParty:{number:'+13525550113'}}]; wxc.nextPatient={id:'c-pat4', number:'+13525550142'}; wxc.answerFail=false; wxc.confFail=true")
    pg.wait_for_timeout(300); pg.evaluate(ONCALL % "int-oc-4"); pg.wait_for_timeout(400)
    w.locator('button[data-conf="int-pat-1"]').click(); pg.wait_for_timeout(4000)
    txt = txtof(pg)
    check("F falls back to manual merge", "Automatic merge stopped" in txt and "rang in" in txt and "Done" in txt)
    pg.screenshot(path="6-manual-fallback.png")
    w.locator("button[data-done]").click(); pg.wait_for_timeout(300)

    # G. patient never arrives -> join cleared
    pg.evaluate("w.task=null; wxc.items=[{id:'c-oncall5', personality:'terminator', state:'connected', remoteParty:{number:'+13525550114'}}]; wxc.confFail=false; wxc.patientArrives=false; w.setAttribute('join-timeout-sec','3')")
    pg.wait_for_timeout(300); pg.evaluate(ONCALL % "int-oc-5"); pg.wait_for_timeout(400)
    n = len(pg.evaluate("calls")); w.locator('button[data-conf="int-pat-1"]').click(); pg.wait_for_timeout(5000)
    cad = [x[1]["data"]["attributes"] for x in since(pg, n) if x[0] == "cad"]
    check("G timeout clears ParkJoin", cad[-1] == {"ParkJoin": "", "ParkJoinTo": ""} and "didn't ring in" in txtof(pg), json.dumps(cad))

    # H. Webex Calling API unavailable (CUCM phone) -> manual from the start
    pg.evaluate("w.task=null; wxc.listFail=true; wxc.patientArrives=true; w.setAttribute('join-timeout-sec','8')")
    pg.wait_for_timeout(300); pg.evaluate(ONCALL % "int-oc-6"); pg.wait_for_timeout(400)
    n = len(pg.evaluate("calls")); w.locator('button[data-conf="int-pat-1"]').click(); pg.wait_for_timeout(1200)
    txt = txtof(pg); s = since(pg, n)
    check("H no API -> manual steps, join still sent", "Automatic merge is off for this join" in txt and [x for x in s if x[0] == "cad"][0][1]["data"]["attributes"]["ParkJoinTo"] == "10031")
    pg.screenshot(path="7-manual.png")

    # I. on-call hangs up mid-join -> join box goes away
    pg.evaluate("w.task=null"); pg.wait_for_timeout(500)
    check("I join cleared when the on-call's call ends", "Conference" not in txtof(pg).split("PARKED")[0])

    # J. auto-merge off: manual mode, no Webex Calling calls at all
    pg.evaluate("wxc.listFail=false; w.setAttribute('auto-merge','off')"); pg.evaluate(ONCALL % "int-oc-7"); pg.wait_for_timeout(400)
    n = len(pg.evaluate("calls")); w.locator('button[data-send="int-pat-1"]').click(); pg.wait_for_timeout(1500)
    s = since(pg, n)
    check("J manual mode makes no Webex Calling API calls", not [x for x in s if x[0] == "fetch" and "/telephony" in x[1]] and "Press Transfer on the phone" in txtof(pg).replace("\n", " "))

    # K. recalled patient comes back -> removed from this PC's list
    pg.evaluate("w.task=null; w.setAttribute('tasks-api','off')"); pg.wait_for_timeout(300)
    pg.evaluate("w.task={interactionId:'int-pat-5', ani:'+13525550155', callAssociatedData:{}}"); pg.wait_for_timeout(300)
    w.locator("#note").fill("Sam Example - refill"); w.locator("button[data-park]").click(); pg.wait_for_timeout(500)
    pg.evaluate("w.task=null"); pg.wait_for_timeout(400)
    before = "Sam Example" in txtof(pg)
    pg.evaluate("w.task={interactionId:'int-pat-5', ani:'+13525550155', callAssociatedData:{ParkRole:{value:'patient'},ParkKey:{value:'int-pat-5'}}}"); pg.wait_for_timeout(400)
    check("K recalled patient leaves the local list", before and "back with you" in txtof(pg) and "Sam Example" not in txtof(pg).split("MY PARKED")[1])

    # L. Tasks API down -> local list fallback
    pg.evaluate("w.task=null; w.setAttribute('tasks-api','on'); window.apiDown=true"); pg.wait_for_timeout(6200)
    check("L API down -> fallback message", "Shared list unavailable" in txtof(pg))

    check("no page errors", not errs, json.dumps(errs))
    print("\n%d/%d passed" % (sum(r[1] for r in results), len(results)))
    b.close()
