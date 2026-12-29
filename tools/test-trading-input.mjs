import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import ts from 'typescript';
const source=readFileSync('shared/trading-input.ts','utf8');
const compiled=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText;
const {TradingInput,tradingChord,TRADING_INPUT_SCRIPT,PRESS_DEADLINE_MS,SEND_TIMEOUT_MS}=await import('data:text/javascript;base64,'+Buffer.from(compiled).toString('base64'));
let count=0;const check=(name,test)=>{assert.ok(test,name);console.log('PASS '+name);count++;};
for(const [text,key,modifiers] of [['Shift+B',66,[16]],['Shift+S',83,[16]],['Alt+Shift+B',66,[18,16]],['Ctrl+Alt+B',66,[17,18]],['Control+Shift+S',83,[17,16]],['F8',119,[]],['Ctrl+1',49,[17]],['Alt+Numpad1',97,[18]]])check(text+' parses one native chord',JSON.stringify(tradingChord(text))===JSON.stringify({key,modifiers}));
for(const bad of ['','B','S','Enter','Ctrl+Enter','Ctrl+B Enter','Ctrl+B Ctrl+S','Win+B','Ctrl+Ctrl+B','Ctrl+Alt','Ctrl+{ENTER}','Ctrl+Alt+%','Shift+Enter'])check('rejects macro or unsupported input: '+bad,!tradingChord(bad));
process.env.WINTOOLKIT_DRYRUN='1';process.env.WINTOOLKIT_DRYRUN_LOG=join(mkdtempSync(join(tmpdir(),'trading-input-')),'commands.jsonl');
const selector={names:['Fixture Trader'],path:'fixture'},bridge=new TradingInput(selector);
check('invalid input is not dispatched',(await bridge.send('Enter')).status==='miss');
check('configured buy hotkey is dispatched',(await bridge.send('Shift+B')).status==='ok');
check('configured sell hotkey is dispatched',(await bridge.send('Shift+S')).status==='ok');
const sent=readFileSync(process.env.WINTOOLKIT_DRYRUN_LOG,'utf8').trim().split('\n').map(JSON.parse);
check('Shift+B is sent as one chord with verified app identity',sent[0].command==='trading-hotkey'&&sent[0].data.chord.key===66&&JSON.stringify(sent[0].data.chord.modifiers)==='[16]'&&sent[0].data.selector.path==='fixture'&&!('keys' in sent[0].data));
check('Shift+S is sent as one chord',sent[1].data.chord.key===83&&JSON.stringify(sent[1].data.chord.modifiers)==='[16]');
check('brings the verified trading app to the front before sending',TRADING_INPUT_SCRIPT.includes('SetForegroundWindow')&&TRADING_INPUT_SCRIPT.includes('Activate')&&TRADING_INPUT_SCRIPT.includes('BringWindowToTop'));
check('foreground, executable and expiry are checked',TRADING_INPUT_SCRIPT.includes('QueryFullProcessImageName')&&TRADING_INPUT_SCRIPT.includes('GetForegroundWindow()!=window')&&TRADING_INPUT_SCRIPT.includes('ToUnixTimeMilliseconds()>deadline'));
check('does not queue or retry old presses',source.includes('this press was not queued')&&PRESS_DEADLINE_MS>=1500&&SEND_TIMEOUT_MS>PRESS_DEADLINE_MS&&!source.includes('SendKeys')&&!source.includes('Date.now() + 200'));
if(process.platform==='win32'){
 // Compile the actual worker and close stdin immediately. No input request is supplied.
 const bootstrap="$s=[Console]::In.ReadLine(); & ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s))))";
 const output=execFileSync('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(bootstrap,'utf16le').toString('base64')],{input:Buffer.from(TRADING_INPUT_SCRIPT).toString('base64')+'\n',encoding:'utf8',windowsHide:true,timeout:15000});
 check('native worker compiles and becomes ready without sending input',JSON.parse(output.trim()).ready===true);
}
const shortcutSource=readFileSync('shared/shortcuts.ts','utf8');
const shortcutCompiled=ts.transpileModule(shortcutSource,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText;
const {shortcutToSendKeys}=await import('data:text/javascript;base64,'+Buffer.from(shortcutCompiled).toString('base64'));
const config=JSON.parse(readFileSync('companion.config.json','utf8'));
for(const command of config.commands){
 if(!command.shortcut) continue;
 const keys=shortcutToSendKeys(command.shortcut);
 check(command.id+' default shortcut '+command.shortcut+' converts to SendKeys',typeof keys==='string'&&keys.length>0);
}
check('indicators / is a literal slash',shortcutToSendKeys('/')==='/');
check('load layout . is a literal dot',shortcutToSendKeys('.')==='.');
check('snapshot uses Ctrl+Alt+S',shortcutToSendKeys('Ctrl+Alt+S')==='^%s');
check('interval 15m keeps Escape, digits and Enter',shortcutToSendKeys('Escape 1 5 Enter')==='{ESC}15{ENTER}');
console.log(`${count} trading input checks passed`);
