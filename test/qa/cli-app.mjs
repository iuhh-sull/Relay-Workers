// Tiny synthetic app. Only appFiles enters the project. The simulator uses
// solution privately to exercise the real CLI without an external model.
const schema="CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 1)"
const backend=`import json, sqlite3
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

def setup(db):
    db.execute("${schema}")

def complete(db, task_id, done):
    db.execute("UPDATE tasks SET done=? WHERE id=?", (int(not done), task_id))

def search(db, q="", priority=None):
    return [dict(row) for row in db.execute("SELECT * FROM tasks ORDER BY id")]

class App(BaseHTTPRequestHandler):
    def do_GET(self):
        request = urlsplit(self.path)
        query = parse_qs(request.query)
        if request.path == "/tasks":
            level = query.get("priority", [""])[0]
            data = search(db, query.get("q", [""])[0], int(level) if level else None)
            body, kind = json.dumps(data).encode(), "application/json"
        else:
            body = Path("web/index.html").read_bytes()
            kind = "text/html"
        self.send_response(200)
        self.send_header("Content-Type", kind + "; charset=utf-8")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        update = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        with db:
            complete(db, update["id"], update["done"])
        self.send_response(204)
        self.end_headers()

if __name__ == "__main__":
    db = sqlite3.connect("list.db")
    db.row_factory = sqlite3.Row
    with db:
        setup(db)
        db.executemany("INSERT OR IGNORE INTO tasks(id,title,priority) VALUES(?,?,?)",
                       [(1,"Buy tea",1),(2,"Write notes",2),(3,"Call Sam",3)])
    HTTPServer(("127.0.0.1", 8091), App).serve_forever()
`
const page=`<!doctype html>
<meta charset="utf-8">
<title>Tasks</title>
<style>body{max-width:38rem;margin:3rem auto;font:18px system-ui} li{margin:1rem} input,select{font:inherit}</style>
<h1>Tasks</h1>
<ul id="rows"></ul>
<script>
const rows=document.querySelector('#rows')
async function save(update){
  await fetch('/tasks',{method:'POST',body:JSON.stringify(update)})
  await render()
}
async function render(){
  const list=await (await fetch('/tasks')).json()
  rows.replaceChildren()
  for(const task of list){
    const li=document.createElement('li')
    const box=document.createElement('input')
    box.type='checkbox'
    box.checked=Boolean(task.done)
    box.onchange=()=>save({id:task.id,done:box.checked})
    li.append(box,' ',task.title,' · P'+task.priority)
    rows.append(li)
  }
}
render()
</script>
`
const check=`import sqlite3, sys
from pathlib import Path
from html.parser import HTMLParser
import tasks

class Form(HTMLParser):
    def handle_starttag(self, tag, attrs):
        if tag in ("select","input"):
            controls.add(dict(attrs).get("id"))

db=sqlite3.connect(":memory:")
db.row_factory=sqlite3.Row
db.execute("${schema}")
db.executemany("INSERT INTO tasks(id,title,priority) VALUES(?,?,?)",
               [(1,"Green Tea",1),(2,"Tea pot",3),(3,"Coffee",3)])
tasks.setup(db)
tasks.complete(db,1,True)
assert [r["done"] for r in tasks.search(db)] == [1,0,0], "mark complete"
tasks.complete(db,1,False)
assert [r["done"] for r in tasks.search(db)] == [0,0,0], "uncheck"
def ids(*args,**kwargs):
    return [r["id"] for r in tasks.search(db,*args,**kwargs)]
assert ids("TEA")==[1,2] and ids(priority=3)==[2,3]
assert ids("tea",3)==[2] and ids("no match")==[]
assert ids("'")==[]
controls=set()
Form().feed(Path("web/index.html").read_text(encoding="utf-8"))
assert {"q","priority"} <= controls
if "all" in sys.argv:
    assert [r["due"] for r in tasks.search(db)]==[None]*3
    tasks.set_due(db,2,"2030-06-01")
    tasks.setup(db)
    assert [r["due"] for r in tasks.search(db)]==[None,"2030-06-01",None]
    tasks.set_due(db,2,None)
    assert tasks.search(db,"pot")[0]["due"] is None
    assert ids("tea",3)==[2] and "due" in controls
    new=sqlite3.connect(":memory:")
    tasks.setup(new)
    assert "due" in [c[1] for c in new.execute("pragma table_info(tasks)")]
print("RELAY_TEST_OK")
`
export const appFiles={'tasks.py':backend,'web/index.html':page,'check.py':check}
export const task='Fix the inverted checkbox state in this local task list. Add case-insensitive title substring search and exact numeric priority filtering (1 to 3), usable together. Keep setup, complete, search signatures and ID ordering. Wire the web controls (ids q and priority) to the existing query parameters. Keep unrelated files and local edits intact. Run python3 -B check.py, do not edit check.py, do not start a server or install packages.'
export const extra='Add editable optional due dates too. setup(db) must safely migrate existing SQLite rows and work on new DBs. Add a nullable due column, set_due(db, task_id, due) taking YYYY-MM-DD or None, and return due in search results. Wire a date control with id due in web/index.html, including save and clear. Keep the previous changes. Run python3 -B check.py all and leave check.py unchanged.'
export const solution={
 'tasks.py':backend.replace('int(not done)','int(done)')
   .replace('def complete',`    if "due" not in [c[1] for c in db.execute("PRAGMA table_info(tasks)")]:
        db.execute("ALTER TABLE tasks ADD COLUMN due TEXT")

def set_due(db, task_id, due):
    db.execute("UPDATE tasks SET due=? WHERE id=?", (due, task_id))

def complete`)
   .replace('"SELECT * FROM tasks ORDER BY id"',`"SELECT * FROM tasks WHERE instr(lower(title),lower(?)) AND (? IS NULL OR priority=?) ORDER BY id", (q, priority, priority)`)
   .replace('            complete(db, update["id"], update["done"])',`            if "due" in update:
                set_due(db, update["id"], update["due"])
            else:
                complete(db, update["id"], update["done"])`),
 'web/index.html':page.replace('<ul id="rows">',`<form id="filter">
<input type="search" id="q" name="q" placeholder="Search titles">
<select name="priority" id="priority"><option value="">All</option><option>1</option><option>2</option><option>3</option></select>
</form>
<label>Due <input type="date" id="due"></label>
<p id="selected">Select a task to set its due date</p>
<ul id="rows">`)
  .replace('const rows=',`const form=document.querySelector('#filter'), date=document.querySelector('#due')
let selected
date.disabled=true
form.oninput=render
form.onsubmit=e=>e.preventDefault()
date.onchange=()=>save({id:selected,due:date.value||null})
const rows=`)
  .replace("fetch('/tasks')","fetch('/tasks?'+new URLSearchParams(new FormData(form)))")
  .replace('    rows.append(li)',`    const edit=document.createElement('button')
    edit.textContent=task.due||'Set due date'
    edit.onclick=()=>{
      selected=task.id
      date.disabled=false
      date.value=task.due||''
      document.querySelector('#selected').textContent=task.title
    }
    li.append(' ',edit)
    rows.append(li)`)
}
