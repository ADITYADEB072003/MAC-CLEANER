#!/usr/bin/env node
// Disk Cleaner for macOS. Zero dependencies. Run: node disk-cleaner.js
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { execFile } = require('child_process');

const HOME = os.homedir(), TOKEN = crypto.randomBytes(16).toString('hex');
let PORT = 4317;
const LIB = path.join(HOME, 'Library'), TRASH = path.join(HOME, '.Trash');
const H = (...p) => path.join(HOME, ...p);
const run = (cmd, args, ms = 90000) => new Promise(r =>
  execFile(cmd, args, { maxBuffer: 1 << 28, timeout: ms }, (e, out) => r(out || '')));
const duKB = async p => parseInt(await run('du', ['-sk', p], 60000)) || 0;

let items = new Map(), nextId = 0;
let job = { running: false, phase: '', error: null };

async function pool(arr, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < arr.length) { try { await fn(arr[i++]); } catch {} } }));
}
const add = o => { o.id = String(nextId++); items.set(o.id, o); };
const exists = p => { try { fs.accessSync(p); return true; } catch { return false; } };

async function scan() {
  if (job.running) return;
  items = new Map(); nextId = 0;
  job = { running: true, phase: 'Checking caches and build junk…', error: null };
  try {
    const fixed = [
      ['Xcode DerivedData', H('Library/Developer/Xcode/DerivedData')],
      ['Xcode iOS DeviceSupport', H('Library/Developer/Xcode/iOS DeviceSupport')],
      ['iOS Simulator caches', H('Library/Developer/CoreSimulator/Caches')],
      ['npm cache', H('.npm/_cacache')],
      ['Hidden ~/.cache', H('.cache')],
      ['Gradle caches', H('.gradle/caches')],
      ['App logs', H('Library/Logs')],
    ];
    await pool(fixed, 6, async ([label, p]) => {
      if (!exists(p)) return;
      const size = await duKB(p);
      if (size > 10240) add({ group: 'safe', label, path: p, size, action: 'delete' });
    });
    const cdir = H('Library/Caches');
    let kids = [];
    try { kids = fs.readdirSync(cdir).map(n => path.join(cdir, n)); } catch {}
    await pool(kids, 8, async p => {
      const size = await duKB(p);
      if (size > 51200) add({ group: 'safe', label: 'Cache: ' + path.basename(p), path: p, size, action: 'delete' });
    });

    job.phase = 'Looking for node_modules folders…';
    const skip = ['(', '-path', LIB, '-o', '-path', TRASH, '-o', '-name', '.git', '-o', '-path', H('.npm'), ')', '-prune', '-o'];
    const nm = (await run('find', [HOME, '-maxdepth', '8', ...skip, '-type', 'd', '-name', 'node_modules', '-print', '-prune'])).split('\n').filter(Boolean);
    await pool(nm, 8, async p => {
      const size = await duKB(p);
      let mtime = 0; try { mtime = fs.statSync(p).mtimeMs; } catch {}
      if (size > 20480) add({ group: 'nm', label: path.relative(HOME, path.dirname(p)) || '~', path: p, size, mtime, action: 'delete' });
    });

    job.phase = 'Finding large files (500 MB+)…';
    const big = (await run('find', [HOME, '-maxdepth', '8', ...skip, '-type', 'f', '-size', '+500M', '-print'])).split('\n').filter(Boolean);
    for (const p of big) {
      try {
        const st = fs.statSync(p);
        add({ group: 'large', label: path.relative(HOME, p), path: p, size: Math.round(st.size / 1024), mtime: st.mtimeMs, action: 'trash' });
      } catch {}
    }
  } catch (e) { job.error = e.message; }
  job.running = false; job.phase = '';
}

async function disk() {
  const l = (await run('df', ['-k', HOME])).trim().split('\n')[1]?.split(/\s+/) || [];
  return { total: +l[1] || 0, avail: +l[3] || 0, trash: await duKB(TRASH) };
}

async function remove(ids) {
  let freed = 0; const errors = [], deleted = [];
  for (const id of ids) {
    const it = items.get(id);
    if (!it) continue;
    try {
      if (!it.path.startsWith(HOME + path.sep)) throw new Error('outside home folder');
      if (it.action === 'trash')
        await new Promise((ok, no) => execFile('osascript', ['-e', 'on run argv', '-e',
          'tell application "Finder" to delete POSIX file (item 1 of argv)', '-e', 'end run', it.path], e => e ? no(e) : ok()));
      else await fs.promises.rm(it.path, { recursive: true, force: true });
      freed += it.size; deleted.push(id); items.delete(id);
    } catch (e) { errors.push(it.label + ': ' + e.message); }
  }
  return { freed, errors, deleted };
}

const readBody = req => new Promise(r => { let s = ''; req.on('data', c => s += c); req.on('end', () => { try { r(JSON.parse(s || '{}')); } catch { r({}); } }); });
const send = (res, o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host || '';
    if (host !== '127.0.0.1:' + PORT && host !== 'localhost:' + PORT) { res.writeHead(403); return res.end(); }
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/') {
      if (u.searchParams.get('t') !== TOKEN) { res.writeHead(403); return res.end('Open the link printed in the terminal.'); }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(PAGE.replace('__TOKEN__', TOKEN));
    }
    if (req.headers['x-token'] !== TOKEN) { res.writeHead(403); return res.end(); }
    if (u.pathname === '/api/disk') return send(res, await disk());
    if (u.pathname === '/api/scan') { scan(); return send(res, { started: true }); }
    if (u.pathname === '/api/status') return send(res, { ...job, items: [...items.values()] });
    if (u.pathname === '/api/delete') return send(res, await remove((await readBody(req)).ids || []));
    if (u.pathname === '/api/empty') { await run('osascript', ['-e', 'tell application "Finder" to empty trash']); return send(res, { ok: true }); }
    res.writeHead(404); res.end();
  } catch (e) { send(res, { error: e.message }, 500); }
});

function start() {
  server.once('error', e => { if (e.code === 'EADDRINUSE' && PORT < 4330) { PORT++; start(); } else { console.error(e); process.exit(1); } });
  server.listen(PORT, '127.0.0.1', () => {
    const url = 'http://127.0.0.1:' + PORT + '/?t=' + TOKEN;
    console.log('\nDisk Cleaner is running. Open this link if it does not open by itself:\n\n  ' + url + '\n\nPress Ctrl+C to quit.');
    run('open', [url]);
  });
}
start();

const PAGE = `<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Disk Cleaner</title>
<style>
:root{--bg:#f2f2f7;--card:#fff;--fg:#1c1c1e;--mut:#8e8e93;--line:#e5e5ea;--acc:#0a84ff;--ok:#30d158;--warn:#ff9f0a;--bad:#ff453a;color-scheme:light dark}
@media(prefers-color-scheme:dark){:root{--bg:#000;--card:#1c1c1e;--fg:#f5f5f7;--mut:#98989d;--line:#2c2c2e}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;padding:28px 20px 120px}
.wrap{max-width:820px;margin:auto}.mut{color:var(--mut)}
.hero{background:var(--card);border-radius:20px;padding:24px;display:flex;gap:24px;align-items:center;flex-wrap:wrap}
.ring{--p:0;width:112px;height:112px;border-radius:50%;background:conic-gradient(var(--c,var(--acc)) calc(var(--p)*1%),var(--line) 0);display:grid;place-items:center;flex:none}
.ring div{width:88px;height:88px;border-radius:50%;background:var(--card);display:grid;place-items:center;text-align:center;font-size:12px;color:var(--mut);line-height:1.2}
.ring b{display:block;font-size:20px;color:var(--fg)}
.hero h1{margin:0 0 4px;font-size:24px}.btns{display:flex;gap:8px;margin-top:14px;flex-wrap:wrap}
button{font:inherit;font-weight:600;border:0;border-radius:12px;padding:10px 18px;background:var(--acc);color:#fff;cursor:pointer}
button.g{background:var(--line);color:var(--fg)}button:disabled{opacity:.45;cursor:default}
.prog{height:4px;background:var(--line);border-radius:4px;margin:16px 0 0;overflow:hidden;display:none}.prog i{display:block;width:35%;height:100%;background:var(--acc);border-radius:4px;animation:s 1.1s infinite ease-in-out}
@keyframes s{0%{margin-left:-35%}100%{margin-left:100%}}
.card{background:var(--card);border-radius:20px;margin-top:18px;overflow:hidden}
.ch{padding:16px 20px;display:flex;gap:12px;align-items:center;border-bottom:1px solid var(--line)}
.ch h2{margin:0;font-size:17px}.ch p{margin:2px 0 0;font-size:13px;color:var(--mut)}.ch .t{margin-left:auto;font-weight:700;white-space:nowrap}
.tag{font-size:11px;font-weight:700;padding:2px 8px;border-radius:20px;color:#fff;margin-left:8px;vertical-align:2px}
.row{display:flex;gap:12px;align-items:center;padding:12px 20px;border-bottom:1px solid var(--line);cursor:pointer;position:relative}
.row:last-child{border:0}.row:hover{background:color-mix(in srgb,var(--acc) 6%,transparent)}
.row .bg{position:absolute;left:0;top:0;bottom:0;background:var(--acc);opacity:.07;pointer-events:none}
.row .n{flex:1;min-width:0;position:relative}.row .n b{display:block;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row .n span{font-size:12px;color:var(--mut);display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row .s{font-weight:600;font-variant-numeric:tabular-nums;position:relative}
input[type=checkbox]{width:18px;height:18px;accent-color:var(--acc);flex:none;position:relative}
footer{position:fixed;left:0;right:0;bottom:0;padding:14px 20px;background:color-mix(in srgb,var(--bg) 80%,transparent);backdrop-filter:blur(20px);border-top:1px solid var(--line)}
footer div{max-width:820px;margin:auto;display:flex;align-items:center;gap:14px;justify-content:space-between}
#del{background:var(--bad)}
.msg{margin-top:18px;padding:14px 18px;border-radius:14px;background:var(--card);display:none}.msg.on{display:block}.msg.e{color:var(--bad)}
.empty{text-align:center;padding:50px 20px;color:var(--mut)}
</style>
<div class=wrap>
<div class=hero>
 <div class=ring id=ring><div><span><b id=pct>–</b>used</span></div></div>
 <div style="flex:1;min-width:220px"><h1 id=free>Reading disk…</h1><div class=mut id=sub></div>
  <div class=btns><button id=scan>Scan my Mac</button><button class=g id=empty>Empty Trash</button></div>
  <div class=prog id=prog><i></i></div><div class=mut id=phase style="margin-top:8px;font-size:13px"></div></div>
</div>
<div class=msg id=msg></div>
<div id=out><div class=empty>Click <b>Scan my Mac</b> to find what is eating your storage.</div></div>
</div>
<footer><div><span id=tot class=mut>Nothing selected</span><button id=del disabled>Delete selected</button></div></footer>
<script>
var T='__TOKEN__',$=function(i){return document.getElementById(i)};
var S={items:[],sel:{},seen:{},running:false,busy:false};
var G={safe:['Safe to clear','Caches and build junk. Apps rebuild these automatically.','#30d158','SAFE'],
 nm:['node_modules','Deleted permanently. Run npm install to restore any project.','#ff9f0a','REINSTALLABLE'],
 large:['Large files','Over 500 MB. Moved to Trash so you can double-check first.','#0a84ff','REVIEW']};
function api(p,b){return fetch(p,{method:b?'POST':'GET',headers:{'x-token':T,'content-type':'application/json'},body:b?JSON.stringify(b):undefined}).then(function(r){if(!r.ok)throw new Error('Server returned '+r.status);return r.json()})}
function fmt(kb){return kb>=1048576?(kb/1048576).toFixed(1)+' GB':kb>=1024?Math.round(kb/1024)+' MB':kb+' KB'}
function esc(s){return String(s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function say(t,err){var m=$('msg');m.textContent=t;m.className='msg on'+(err?' e':'');if(!err)setTimeout(function(){m.className='msg'},6000)}
function ids(g){return S.items.filter(function(i){return i.group===g}).map(function(i){return i.id})}
function disk(){return api('/api/disk').then(function(d){
 var used=Math.round(100-d.avail/d.total*100);$('pct').textContent=used+'%';
 var r=$('ring');r.style.setProperty('--p',used);r.style.setProperty('--c',used>90?'var(--bad)':used>75?'var(--warn)':'var(--acc)');
 $('free').textContent=fmt(d.avail)+' free';$('sub').textContent='of '+fmt(d.total)+(d.trash?' · Trash holds '+fmt(d.trash):'');
 }).catch(function(e){$('free').textContent='Could not read disk';say(e.message,1)})}
function total(){var t=0,n=0;S.items.forEach(function(i){if(S.sel[i.id]){t+=i.size;n++}});
 $('tot').textContent=n?n+' selected · '+fmt(t)+' to free':'Nothing selected';$('del').disabled=!n||S.busy}
function render(){var h='';
 ['safe','nm','large'].forEach(function(g){var L=S.items.filter(function(i){return i.group===g}).sort(function(a,b){return b.size-a.size});if(!L.length)return;
  var sum=L.reduce(function(s,i){return s+i.size},0),all=L.every(function(i){return S.sel[i.id]});
  h+='<div class=card><div class=ch><input type=checkbox data-g="'+g+'"'+(all?' checked':'')+'><div><h2>'+G[g][0]+'<span class=tag style="background:'+G[g][2]+'">'+G[g][3]+'</span></h2><p>'+G[g][1]+'</p></div><span class=t>'+fmt(sum)+'</span></div>';
  L.forEach(function(i){h+='<label class=row><span class=bg style="width:'+Math.max(2,i.size/L[0].size*100)+'%"></span><input type=checkbox data-id="'+i.id+'"'+(S.sel[i.id]?' checked':'')+'><span class=n><b>'+esc(i.label)+'</b><span>'+esc(i.path.replace(/^\\/Users\\/[^\\/]+/,'~'))+(i.mtime?' · '+new Date(i.mtime).toLocaleDateString():'')+'</span></span><span class=s>'+fmt(i.size)+'</span></label>'});
  h+='</div>'});
 if(!h&&!S.running&&S.scanned)h='<div class=empty>Nothing big found. Your Mac is in good shape.</div>';
 if(h||S.scanned)$('out').innerHTML=h;
 $('out').querySelectorAll('input[data-id]').forEach(function(c){c.onchange=function(){c.checked?S.sel[c.dataset.id]=1:delete S.sel[c.dataset.id];render()}});
 $('out').querySelectorAll('input[data-g]').forEach(function(c){c.onchange=function(){ids(c.dataset.g).forEach(function(i){c.checked?S.sel[i]=1:delete S.sel[i]});render()}});
 total()}
function poll(){api('/api/status').then(function(r){
  S.running=r.running;S.scanned=true;
  r.items.forEach(function(i){if(!S.seen[i.id]){S.seen[i.id]=1;if(i.group==='safe')S.sel[i.id]=1}});
  S.items=r.items;$('phase').textContent=r.phase||'';$('prog').style.display=r.running?'block':'none';
  $('scan').disabled=r.running;$('scan').textContent=r.running?'Scanning…':'Scan again';
  if(r.error)say('Scan problem: '+r.error,1);
  render();if(r.running)setTimeout(poll,700);else disk();
 }).catch(function(e){say('Lost connection to the app: '+e.message+'. Is the terminal still running?',1)})}
$('scan').onclick=function(){S.items=[];S.sel={};S.seen={};S.scanned=false;$('out').innerHTML='';api('/api/scan',{}).then(function(){setTimeout(poll,300)}).catch(function(e){say(e.message,1)})};
$('del').onclick=function(){var n=Object.keys(S.sel).length;
 if(!confirm('Remove '+n+' item(s)?\\n\\nCaches and node_modules are deleted permanently. Large files go to the Trash.'))return;
 S.busy=true;$('del').textContent='Deleting…';total();
 api('/api/delete',{ids:Object.keys(S.sel)}).then(function(r){
  var gone={};r.deleted.forEach(function(i){gone[i]=1});S.items=S.items.filter(function(i){return !gone[i.id]});S.sel={};
  say('Freed about '+fmt(r.freed)+'.'+(r.errors.length?' Could not remove: '+r.errors.join('; '):''),r.errors.length>0);
  S.busy=false;$('del').textContent='Delete selected';render();disk();
 }).catch(function(e){S.busy=false;$('del').textContent='Delete selected';say(e.message,1);total()})};
$('empty').onclick=function(){if(!confirm('Permanently empty the Trash?'))return;api('/api/empty',{}).then(function(){say('Trash emptied.');disk()}).catch(function(e){say(e.message,1)})};
disk();poll();
</script></html>`;