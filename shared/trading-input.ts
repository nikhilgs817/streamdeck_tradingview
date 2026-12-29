import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync } from "node:fs";
import type { AppSelector } from "./companion-specs.js";
import type { PsResult } from "./ps.js";

export type TradingChord = { key: number; modifiers: number[] };
/** How long a Buy/Sell press may take to focus TradingView and send one chord. */
export const PRESS_DEADLINE_MS = 2000;
/** Node-side wait for the native worker; longer than the press deadline so a late reply is still read. */
export const SEND_TIMEOUT_MS = 3500;
const READY_TIMEOUT_MS = 4000;

/** Exactly one app hotkey. Trade actions never append Enter or a second shortcut. */
export function tradingChord(text: string): TradingChord | undefined {
	if (!text.trim() || /\s/.test(text.trim())) return;
	const parts = text.split("+").map(p => p.toLowerCase());
	const modifiers: number[] = [];
	let key: number | undefined;
	for (const part of parts) {
		const modifier = ({ ctrl: 0x11, control: 0x11, alt: 0x12, shift: 0x10 } as Record<string, number>)[part];
		if (modifier) { if (modifiers.includes(modifier)) return; modifiers.push(modifier); continue; }
		if (key !== undefined) return;
		if (/^[a-z0-9]$/.test(part)) key = part.toUpperCase().charCodeAt(0);
		else if (/^f([1-9]|1\d|2[0-4])$/.test(part)) key = 0x6f + Number(part.slice(1));
		else if (/^(numpad|kp_)[0-9]$/.test(part)) key = 0x60 + Number(part.slice(-1));
		else return;
	}
	// TradingView Buy/Sell are Shift+B / Shift+S. Require a modifier or an F-key so a bare letter cannot fire an order.
	if (key === undefined || (!modifiers.length && !(key >= 0x70 && key <= 0x87))) return;
	return { key, modifiers };
}

export const TRADING_INPUT_SCRIPT = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
public static class TradingKeyboard {
 [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION data; }
 [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mouse; [FieldOffset(0)] public KEYBDINPUT keyboard; }
 [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int x,y; public uint mouseData,flags,time; public UIntPtr extra; }
 [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort key,scan; public uint flags,time; public UIntPtr extra; }
 delegate bool EnumProc(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w,out uint pid);
 [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
 [DllImport("user32.dll",SetLastError=true)] static extern uint SendInput(uint count,INPUT[] inputs,int size);
 [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
 [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
 [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
 [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
 [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
 [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
 [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
 [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool QueryFullProcessImageName(IntPtr p,uint flags,StringBuilder path,ref uint size);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr p);
 static INPUT Key(int key,bool up) { return new INPUT { type=1,data=new UNION { keyboard=new KEYBDINPUT { key=(ushort)key,flags=up?2u:0u } } }; }
 static bool Identity(uint pid,string[] names,string pattern) {
  if(pid==0) return false;
  string name; try { name=Process.GetProcessById((int)pid).ProcessName; } catch { return false; }
  if(!Array.Exists(names,n=>String.Equals(n,name,StringComparison.OrdinalIgnoreCase))) return false;
  IntPtr handle=OpenProcess(0x1000,false,pid); if(handle==IntPtr.Zero) return false;
  var path=new StringBuilder(32768); uint length=(uint)path.Capacity;
  try { if(!QueryFullProcessImageName(handle,0,path,ref length)) return false; } finally { CloseHandle(handle); }
  return String.IsNullOrEmpty(pattern)||Regex.IsMatch(path.ToString(),pattern,RegexOptions.IgnoreCase);
 }
 static string Activate(string[] names,string pattern) {
  IntPtr fg=GetForegroundWindow(); uint fpid=0;
  if(fg!=IntPtr.Zero) GetWindowThreadProcessId(fg,out fpid);
  if(Identity(fpid,names,pattern)) return "ok";
  IntPtr best=IntPtr.Zero;
  EnumWindows(delegate (IntPtr h, IntPtr l) {
   if(!IsWindowVisible(h) || GetWindow(h,4)!=IntPtr.Zero || GetWindowTextLength(h)==0) return true;
   uint wp; GetWindowThreadProcessId(h,out wp);
   if(Identity(wp,names,pattern)) { best=h; return false; }
   return true;
  }, IntPtr.Zero);
  if(best==IntPtr.Zero) return "missing";
  if(IsIconic(best)) ShowWindow(best,9);
  uint fgThread=fg==IntPtr.Zero?0:GetWindowThreadProcessId(fg,out fpid), me=GetCurrentThreadId();
  bool attached=fgThread!=0 && fgThread!=me && AttachThreadInput(me,fgThread,true);
  BringWindowToTop(best);
  bool ok=SetForegroundWindow(best);
  if(attached) AttachThreadInput(me,fgThread,false);
  if(!ok) { keybd_event(0x12,0,0,UIntPtr.Zero); keybd_event(0x12,0,2,UIntPtr.Zero); SetForegroundWindow(best); }
  Thread.Sleep(90);
  fg=GetForegroundWindow();
  if(fg==IntPtr.Zero) return "foreground";
  GetWindowThreadProcessId(fg,out fpid);
  return Identity(fpid,names,pattern)?"ok":"foreground";
 }
 public static string Send(string[] names,string pattern,int key,int[] modifiers,long deadline) {
  if(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()>deadline) return "expired";
  string activated=Activate(names,pattern);
  if(activated!="ok") return activated;
  if(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()>deadline) return "expired";
  IntPtr window=GetForegroundWindow(); uint pid; GetWindowThreadProcessId(window,out pid);
  if(!Identity(pid,names,pattern)) return pid==0?"foreground":"identity";
  foreach(int modifier in new[]{0x10,0x11,0x12,0x5b,0x5c}) if((GetAsyncKeyState(modifier)&0x8000)!=0) return "modifier";
  if(GetForegroundWindow()!=window || DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()>deadline) return "expired";
  var inputs=new INPUT[modifiers.Length*2+2]; int index=0;
  foreach(int modifier in modifiers) inputs[index++]=Key(modifier,false);
  inputs[index++]=Key(key,false); inputs[index++]=Key(key,true);
  for(int i=modifiers.Length-1;i>=0;i--) inputs[index++]=Key(modifiers[i],true);
  return SendInput((uint)inputs.Length,inputs,Marshal.SizeOf(typeof(INPUT)))==inputs.Length?"ok":"unconfirmed";
 }
}
'@
[Console]::WriteLine('{"ready":true}')
while($null -ne ($line=[Console]::ReadLine())){
 $data=$null
 try {
  $data=$line | ConvertFrom-Json
  $status=[TradingKeyboard]::Send([string[]]$data.selector.names,[string]$data.selector.path,[int]$data.chord.key,[int[]]$data.chord.modifiers,[long]$data.deadline)
  [Console]::WriteLine((@{id=$data.id;status=$status} | ConvertTo-Json -Compress))
 } catch { $rid=0; try { $rid=[int]$data.id } catch { }; [Console]::WriteLine((@{id=$rid;status='unconfirmed'} | ConvertTo-Json -Compress)) }
}
`;

/** A warmed worker; no queue, delayed send, repeat-on-hold or automatic retry. Order keys focus the verified trading app first. */
export class TradingInput {
	#worker?: ChildProcessWithoutNullStreams;
	#ready = false;
	#sequence = 0;
	#lastError = "";
	#readyWaiters: Array<(ok: boolean) => void> = [];
	#pending?: { id: number; resolve: (result: PsResult) => void; timer: NodeJS.Timeout };
	constructor(readonly selector: AppSelector) {}
	warm(): void {
		if (this.#worker || process.env.WINTOOLKIT_DRYRUN === "1" || process.platform !== "win32") return;
		const bootstrap = "$s=[Console]::In.ReadLine(); & ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s))))";
		const worker = this.#worker = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(bootstrap, "utf16le").toString("base64")], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
		let buffer = "";
		worker.stdin.on("error", () => {});
		worker.stderr.on("data", (part: Buffer) => { this.#lastError = (this.#lastError + part.toString("utf8")).trim().slice(-500); });
		worker.stdout.on("data", (part: Buffer) => {
			buffer += part.toString("utf8");
			if (buffer.length > 4096) { worker.kill(); return; }
			let at;
			while ((at = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
				try {
					const response = JSON.parse(line);
					if (response.ready === true) { this.#ready = true; this.#signalReady(true); }
					else if (this.#pending && response.id === this.#pending.id) this.#finish(this.#result(response.status));
				} catch { /* only bounded protocol JSON is accepted */ }
			}
		});
		const lost = () => { if (this.#worker !== worker) return; this.#worker = undefined; this.#ready = false; this.#signalReady(false); this.#finish(this.#result("unconfirmed")); };
		worker.on("error", lost); worker.on("exit", lost);
		worker.stdin.write(Buffer.from(TRADING_INPUT_SCRIPT, "utf8").toString("base64") + "\n");
	}
	#signalReady(ok: boolean): void {
		const waiters = this.#readyWaiters;
		this.#readyWaiters = [];
		for (const waiter of waiters) waiter(ok);
	}
	async #waitUntilReady(timeoutMs: number): Promise<boolean> {
		if (this.#ready && this.#worker) return true;
		this.warm();
		if (this.#ready && this.#worker) return true;
		if (!this.#worker) return false;
		return await new Promise(resolve => {
			const timer = setTimeout(() => resolve(this.#ready && !!this.#worker), timeoutMs);
			this.#readyWaiters.push(ok => { clearTimeout(timer); resolve(ok && this.#ready && !!this.#worker); });
		});
	}
	#result(status: string): PsResult {
		if (status === "ok") return { status: "ok", message: "App hotkey sent" };
		const messages: Record<string, string> = { foreground: "TradingView did not come to the front; no hotkey was sent", identity: "The trading app could not be verified", modifier: "Release keyboard modifiers and press again", expired: "Press expired; no hotkey was sent", missing: "Open TradingView first", unconfirmed: "Input result is unknown; check the app before pressing again" };
		const detail = this.#lastError ? ` (${this.#lastError})` : "";
		return { status: "miss", message: (messages[status] || "Trading input is unavailable") + (status === "unconfirmed" ? detail : "") };
	}
	#finish(result: PsResult): void { const pending = this.#pending; if (!pending) return; this.#pending = undefined; clearTimeout(pending.timer); pending.resolve(result); }
	async send(shortcut: string): Promise<PsResult> {
		const chord = tradingChord(shortcut);
		if (!chord) return { status: "miss", message: "Set one app hotkey, such as Shift+B, Ctrl+Alt+B or F8" };
		if (process.env.WINTOOLKIT_DRYRUN === "1" || process.platform !== "win32") {
			if (process.env.WINTOOLKIT_DRYRUN_LOG) appendFileSync(process.env.WINTOOLKIT_DRYRUN_LOG, JSON.stringify({ command: "trading-hotkey", data: { selector: this.selector, shortcut, chord } }) + "\n");
			return { status: "ok", message: "Trading hotkey simulated" };
		}
		if (!await this.#waitUntilReady(READY_TIMEOUT_MS)) return { status: "miss", message: this.#lastError ? `Trading keyboard is unavailable: ${this.#lastError}` : "Trading keyboard is starting; press again when ready" };
		if (this.#pending) return { status: "miss", message: "Previous key is still processing; this press was not queued" };
		return new Promise(resolve => {
			const id = ++this.#sequence;
			this.#pending = { id, resolve, timer: setTimeout(() => { this.#finish(this.#result("unconfirmed")); this.#worker?.kill(); }, SEND_TIMEOUT_MS) };
			this.#worker!.stdin.write(JSON.stringify({ id, selector: this.selector, chord, deadline: Date.now() + PRESS_DEADLINE_MS }) + "\n");
		});
	}
	close(): void { this.#ready = false; this.#signalReady(false); this.#worker?.kill(); }
}
