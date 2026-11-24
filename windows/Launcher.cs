// Prong.exe: the Windows shell, the counterpart of macos/Sources/main.swift. A window with WebView2 (the Edge engine
// built into Windows) shows the interface that the bundled git engine serves (bin\node.exe server\src\index.js,
// started on a free port from 8790). The page reaches the shell through window.chrome.webview (src/desktop.ts):
// the folder picker, links in the default browser, Explorer, the window title, files dropped on the window.
// The engine runs in a job object, so it ends with the window even when Prong.exe is killed.
// Engine log: %USERPROFILE%\.prong\engine.log. Built by windows\build.ps1 with the C# 5 compiler of .NET Framework 4.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("Prong")]
[assembly: AssemblyProduct("Prong")]
[assembly: AssemblyDescription("Prong, a git client")]
[assembly: AssemblyVersion("0.1.0.0")]

static class Program
{
    internal static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
    internal static readonly string StateDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".prong");
    internal static readonly string LogFile = Path.Combine(StateDir, "engine.log");
    internal static readonly string LocalDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Prong");
    static readonly string WebView2Dir = Path.Combine(Root, @"bin\webview2");

    [STAThread]
    static int Main()
    {
        // the WebView2 assemblies live in bin\webview2; they load from there before any of their types is touched
        AppDomain.CurrentDomain.AssemblyResolve += (s, e) =>
        {
            string file = Path.Combine(WebView2Dir, new AssemblyName(e.Name).Name + ".dll");
            return File.Exists(file) ? Assembly.LoadFrom(file) : null;
        };
        Native.SetDpiAwareness();
        bool first;
        using (var single = new Mutex(true, @"Local\space.zenkovich.prong.window", out first))
        {
            if (!first)
            {
                Native.ShowOtherInstance();
                return 0;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            return Run();
        }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static int Run()
    {
        Directory.CreateDirectory(StateDir);
        Directory.CreateDirectory(LocalDir);
        Engine engine = new Engine();
        try
        {
            if (!Shell.HasRuntime())
            {
                // no WebView2 Runtime (an old Windows 10): the interface in the default browser while this runs
                engine.Start();
                if (!engine.WaitHealthy(TimeSpan.FromSeconds(30))) { Native.Message("The git engine did not start. See " + LogFile, true); return 1; }
                Process.Start(engine.Url);
                if (Native.Ask("Prong needs the Microsoft Edge WebView2 Runtime for its own window, and it is not installed, so Prong opened in your browser.\n\nOpen the download page of the runtime?"))
                    Process.Start("https://go.microsoft.com/fwlink/p/?LinkId=2124703");
                Native.Message("Prong runs at " + engine.Url + " in your browser.\n\nPress OK to stop it.", false);
                return 0;
            }
            Application.Run(new Shell(engine));
            return 0;
        }
        catch (Exception e)
        {
            Native.Message("Prong could not start: " + e.Message, true);
            return 1;
        }
        finally
        {
            engine.Stop();
        }
    }
}

/** The git engine: node in a job object that ends it with Prong, its output in engine.log. */
sealed class Engine
{
    public int Port;
    public string Url { get { return "http://127.0.0.1:" + Port + "/"; } }
    Process process;
    IntPtr job = IntPtr.Zero;
    StreamWriter log;
    readonly object logLock = new object();

    public void Start()
    {
        Port = FreePort(8790);
        string node = Path.Combine(Program.Root, @"bin\node.exe");
        string entry = Path.Combine(Program.Root, @"server\src\index.js");
        var psi = new ProcessStartInfo(node, "\"" + entry + "\"");
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.StandardOutputEncoding = Encoding.UTF8;
        psi.StandardErrorEncoding = Encoding.UTF8;
        psi.WorkingDirectory = Program.Root;
        psi.EnvironmentVariables["PRONG_PORT"] = Port.ToString();
        psi.EnvironmentVariables["PRONG_WEB_DIR"] = Path.Combine(Program.Root, "web");

        log = new StreamWriter(new FileStream(Program.LogFile, FileMode.Create, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false));
        log.AutoFlush = true;
        process = new Process();
        process.StartInfo = psi;
        DataReceivedEventHandler write = (s, e) => { if (e.Data != null) Log(e.Data); };
        process.OutputDataReceived += write;
        process.ErrorDataReceived += write;
        process.Start();
        job = Native.KillOnCloseJob(process);
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
    }

    public void Log(string line)
    {
        if (log == null) return;
        lock (logLock) log.WriteLine(line);
    }

    public bool WaitHealthy(TimeSpan limit)
    {
        DateTime until = DateTime.UtcNow + limit;
        while (DateTime.UtcNow < until)
        {
            if (process == null || process.HasExited) return false;
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(Url + "api/health");
                req.Timeout = 1500;
                req.Proxy = null;
                using (var res = (HttpWebResponse)req.GetResponse()) if (res.StatusCode == HttpStatusCode.OK) return true;
            }
            catch { }
            Thread.Sleep(150);
        }
        return false;
    }

    /** A call to the engine's API from the shell (the page's own calls go straight to the engine). */
    public void Post(string path, string json)
    {
        using (var client = new WebClient())
        {
            client.Proxy = null;
            client.Encoding = Encoding.UTF8;
            client.Headers[HttpRequestHeader.ContentType] = "application/json";
            client.UploadString(Url + path.TrimStart('/'), json);
        }
    }

    public void Stop()
    {
        try { if (process != null && !process.HasExited) process.Kill(); } catch { }
        if (job != IntPtr.Zero) { Native.CloseHandle(job); job = IntPtr.Zero; }
    }

    static int FreePort(int preferred)
    {
        for (int port = preferred; port < preferred + 50; port++)
        {
            var l = new TcpListener(IPAddress.Loopback, port);
            try { l.Start(); return port; }
            catch (SocketException) { }
            finally { try { l.Stop(); } catch { } }
        }
        var any = new TcpListener(IPAddress.Loopback, 0);
        any.Start();
        int p = ((IPEndPoint)any.LocalEndpoint).Port;
        any.Stop();
        return p;
    }
}

/** The window: WebView2 on the engine's page, the bridge, and links that leave Prong going to the default browser. */
sealed class Shell : Form
{
    const string Version = "0.1.0";
    const int MenuReload = 0x1001, MenuLog = 0x1002, MenuDevTools = 0x1003;
    readonly Engine engine;
    readonly WebView2 web = new WebView2();
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly string placementFile = Path.Combine(Program.LocalDir, "window.txt");
    bool ready;

    public static bool HasRuntime()
    {
        string dir = Path.Combine(Program.Root, @"bin\webview2", Native.Arm64 ? "arm64" : "x64");
        CoreWebView2Environment.SetLoaderDllFolderPath(dir);
        try { return !string.IsNullOrEmpty(CoreWebView2Environment.GetAvailableBrowserVersionString()); }
        catch (WebView2RuntimeNotFoundException) { return false; }
    }

    public Shell(Engine engine)
    {
        this.engine = engine;
        Text = "Prong";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        BackColor = Color.FromArgb(0x0f, 0x11, 0x13);
        MinimumSize = new Size(900, 600);
        RestorePlacement();
        web.Dock = DockStyle.Fill;
        web.DefaultBackgroundColor = BackColor;
        Controls.Add(web);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        IntPtr menu = Native.GetSystemMenu(Handle, false);
        Native.AppendMenu(menu, 0x800, IntPtr.Zero, null); // separator
        Native.AppendMenu(menu, 0, (IntPtr)MenuReload, "Reload the interface");
        Native.AppendMenu(menu, 0, (IntPtr)MenuLog, "Engine log");
        Native.AppendMenu(menu, 0, (IntPtr)MenuDevTools, "Developer tools");
        Native.SetDarkFrame(Handle, BackColor);
        // the frame is measured again: without the caption (WM_NCCALCSIZE below) from the first paint on
        Native.RefreshFrame(Handle);
        UpdateTopEdge();
    }

    // ---------- the window's top: the page's tab bar is the title bar ----------

    /**
     * The window has no caption: its client area starts at the top of the window, and the tab bar of the page is
     * where the window is dragged (CSS app-region: drag), double-clicked to maximize and right-clicked for the
     * system menu; the page draws minimize, maximize and close. The frame on the other sides stays, with its resize
     * borders and Windows 11's shadow and corners. The page covers the client area, so the top resize border is a
     * strip of the window itself above it, in the tab bar's colour; a maximized window has none.
     */
    bool Maximized { get { return Native.IsZoomed(Handle); } }
    int TopEdge { get { return Maximized ? 0 : Math.Max(4, (int)Math.Round(6 * Native.Dpi(Handle) / 96.0)); } }

    void UpdateTopEdge()
    {
        int top = TopEdge;
        if (Padding.Top != top) Padding = new Padding(0, top, 0, 0);
    }

    bool wasMaximized;

    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        if (!IsHandleCreated) return;
        UpdateTopEdge();
        bool max = Maximized;
        if (max == wasMaximized) return;
        wasMaximized = max;
        if (ready && web.CoreWebView2 != null) web.CoreWebView2.ExecuteScriptAsync(WindowStateScript());
    }

    string WindowStateScript()
    {
        string max = Maximized ? "true" : "false";
        return "if (window.__PRONG_DESKTOP__) window.__PRONG_DESKTOP__.maximized = " + max + "; window.dispatchEvent(new CustomEvent('prong-window', { detail: { maximized: " + max + " } }));";
    }

    protected override void WndProc(ref Message m)
    {
        const int WM_NCCALCSIZE = 0x0083, WM_NCHITTEST = 0x0084, WM_SYSCOMMAND = 0x0112;
        if (m.Msg == WM_NCCALCSIZE && m.WParam != IntPtr.Zero)
        {
            // what Windows works out with a caption, then the top taken back: no caption, the other borders kept;
            // a maximized window reaches past the screen by its frame, which the top keeps out of sight
            var p = (Native.NCCALCSIZE_PARAMS)Marshal.PtrToStructure(m.LParam, typeof(Native.NCCALCSIZE_PARAMS));
            int top = p.rgrc0.Top;
            base.WndProc(ref m);
            p = (Native.NCCALCSIZE_PARAMS)Marshal.PtrToStructure(m.LParam, typeof(Native.NCCALCSIZE_PARAMS));
            p.rgrc0.Top = top + (Maximized ? Native.FrameHeight(Handle) : 0);
            Marshal.StructureToPtr(p, m.LParam, false);
            m.Result = IntPtr.Zero;
            return;
        }
        if (m.Msg == WM_NCHITTEST)
        {
            base.WndProc(ref m);
            if ((int)m.Result == 1 /* HTCLIENT */ && !Maximized)
            {
                long lp = m.LParam.ToInt64();
                Point at = PointToClient(new Point((short)(lp & 0xFFFF), (short)((lp >> 16) & 0xFFFF)));
                int edge = TopEdge;
                if (at.Y < edge) m.Result = (IntPtr)(at.X < edge * 2 ? 13 /* HTTOPLEFT */ : at.X >= ClientSize.Width - edge * 2 ? 14 /* HTTOPRIGHT */ : 12 /* HTTOP */);
            }
            return;
        }
        if (m.Msg == WM_SYSCOMMAND && web.CoreWebView2 != null)
        {
            int id = (int)m.WParam & 0xFFFF;
            if (id == MenuReload) { web.CoreWebView2.Reload(); return; }
            if (id == MenuDevTools) { web.CoreWebView2.OpenDevToolsWindow(); return; }
        }
        if (m.Msg == WM_SYSCOMMAND && ((int)m.WParam & 0xFFFF) == MenuLog) { Open(Program.LogFile); return; }
        base.WndProc(ref m);
    }

    /** The window menu (Restore, Move, Size, … and Prong's items) where the pointer is: the icon in the tab bar. */
    void ShowSystemMenu()
    {
        IntPtr menu = Native.GetSystemMenu(Handle, false);
        bool max = Maximized;
        Native.EnableMenuItem(menu, 0xF120 /* SC_RESTORE */, max ? 0u : 1u);
        Native.EnableMenuItem(menu, 0xF030 /* SC_MAXIMIZE */, max ? 1u : 0u);
        Native.EnableMenuItem(menu, 0xF010 /* SC_MOVE */, max ? 1u : 0u);
        Native.EnableMenuItem(menu, 0xF000 /* SC_SIZE */, max ? 1u : 0u);
        Point at = Cursor.Position;
        int cmd = Native.TrackPopupMenu(menu, 0x100 /* TPM_RETURNCMD */ | 0x2 /* TPM_RIGHTBUTTON */, at.X, at.Y, 0, Handle, IntPtr.Zero);
        if (cmd != 0) Native.PostMessage(Handle, 0x0112, (IntPtr)cmd, IntPtr.Zero);
    }

    /** The tab bar's colour, from the page: the strip above it and the frame take it, so the top reads as one bar. */
    void SetChrome(string hex)
    {
        Color c;
        try { c = ColorTranslator.FromHtml(hex); }
        catch { return; }
        BackColor = c;
        web.DefaultBackgroundColor = c;
        Native.SetDarkFrame(Handle, c);
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        try
        {
            Task<bool> started = Task.Run(() => { engine.Start(); return engine.WaitHealthy(TimeSpan.FromSeconds(30)); });
            var options = new CoreWebView2EnvironmentOptions();
            var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Program.LocalDir, "WebView2"), options);
            await web.EnsureCoreWebView2Async(env);
            CoreWebView2 core = web.CoreWebView2;
            CoreWebView2Settings s = core.Settings;
            // the page has its own shortcuts for Ctrl+W, T, N, F, R, P, +, -, 0; the browser's would close or reload it
            s.AreBrowserAcceleratorKeysEnabled = false;
            s.IsZoomControlEnabled = false;
            s.IsPinchZoomEnabled = false;
            s.IsStatusBarEnabled = false;
            s.IsSwipeNavigationEnabled = false;
            s.IsGeneralAutofillEnabled = false;
            s.IsPasswordAutosaveEnabled = false;
            // CSS app-region: drag in the page moves the window, as a title bar does (the window has no caption)
            s.IsNonClientRegionSupportEnabled = true;
            await core.AddScriptToExecuteOnDocumentCreatedAsync(Injected());
            core.WebMessageReceived += OnMessage;
            core.NewWindowRequested += (o, a) => { a.Handled = true; OpenLink(a.Uri); };
            core.NavigationStarting += (o, a) =>
            {
                if (Ours(a.Uri)) return;
                a.Cancel = true;
                OpenLink(a.Uri);
            };
            core.ProcessFailed += (o, a) =>
            {
                engine.Log("[shell] webview process failed: " + a.ProcessFailedKind);
                if (a.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited || a.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessUnresponsive) core.Reload();
            };
            if (await started)
            {
                ready = true;
                core.Navigate(engine.Url);
            }
            else
            {
                core.NavigateToString("<body style='background:#0f1113;color:#d9dee3;font:14px \"JetBrains Mono\",Consolas,monospace;padding:40px'>Prong: the git engine did not start. See " + WebUtility.HtmlEncode(Program.LogFile) + "</body>");
            }
        }
        catch (Exception ex)
        {
            Native.Message("Prong could not open its window: " + ex.Message, true);
            Close();
        }
    }

    protected override void OnActivated(EventArgs e)
    {
        base.OnActivated(e);
        // the macOS shell's event for the app coming back to the front: the repository is read again
        if (ready && web.CoreWebView2 != null) web.CoreWebView2.ExecuteScriptAsync("window.dispatchEvent(new Event('prong-activate'))");
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        SavePlacement();
        base.OnFormClosing(e);
    }

    string Injected()
    {
        // titleBar 'custom': the page's tab bar is the window's title bar, with its own minimize, maximize and close
        // (whether the window is maximized the page asks: { cmd: 'window', action: 'state' })
        return "window.__PRONG_DESKTOP__ = { version: '" + Version + "', platform: 'windows', titleBar: 'custom' };\n" +
            "(function () {\n" +
            "  var send = function (text) { try { window.chrome.webview.postMessage({ cmd: 'log', text: String(text).slice(0, 600) }); } catch (e) {} };\n" +
            "  var ce = console.error; console.error = function () { send('console.error: ' + Array.prototype.map.call(arguments, String).join(' ')); ce.apply(console, arguments); };\n" +
            "  window.addEventListener('error', function (e) { send('error: ' + e.message + ' @ ' + e.filename + ':' + e.lineno); });\n" +
            "  window.addEventListener('unhandledrejection', function (e) { send('unhandledrejection: ' + (e.reason && e.reason.stack || e.reason)); });\n" +
            "})();";
    }

    bool Ours(string uri)
    {
        return uri.StartsWith(engine.Url, StringComparison.OrdinalIgnoreCase) || uri.StartsWith("about:", StringComparison.OrdinalIgnoreCase) || uri.StartsWith("data:", StringComparison.OrdinalIgnoreCase);
    }

    // ---------- bridge: { id, cmd, ... } in, window.__prongReply(id, result) out ----------

    void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        Dictionary<string, object> m;
        try { m = json.Deserialize<Dictionary<string, object>>(e.WebMessageAsJson); }
        catch { return; }
        if (m == null) return;
        object id = Get(m, "id");
        string cmd = Get(m, "cmd") as string ?? "";
        object result = true;
        try
        {
            switch (cmd)
            {
                case "log":
                    engine.Log("js " + (Get(m, "text") as string ?? ""));
                    return;
                case "pickFolder":
                    result = FolderPicker.Pick(Handle, Get(m, "message") as string, Get(m, "prompt") as string);
                    break;
                case "reveal":
                    Reveal(Get(m, "path") as string);
                    break;
                case "openTerminal":
                    string dir = Get(m, "path") as string ?? "";
                    Task.Run(() => { try { engine.Post("/api/system/terminal", json.Serialize(new Dictionary<string, object> { { "path", dir } })); } catch (Exception ex) { engine.Log("[shell] terminal: " + ex.Message); } });
                    break;
                case "openExternal":
                    result = OpenLink(Get(m, "url") as string);
                    break;
                case "setTitle":
                    string title = Get(m, "title") as string;
                    Text = string.IsNullOrEmpty(title) ? "Prong" : title;
                    break;
                case "window":
                    string action = Get(m, "action") as string ?? "";
                    if (action == "minimize") WindowState = FormWindowState.Minimized;
                    else if (action == "maximize") WindowState = Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
                    else if (action == "close") BeginInvoke(new Action(Close));
                    else if (action == "menu") BeginInvoke(new Action(ShowSystemMenu));
                    // 'state' and every other action answer whether the window is maximized
                    result = action == "maximize" ? WindowState == FormWindowState.Maximized : Maximized;
                    break;
                case "chrome":
                    SetChrome(Get(m, "color") as string ?? "");
                    break;
                case "droppedPath":
                    result = null;
                    if (e.AdditionalObjects != null)
                        foreach (object o in e.AdditionalObjects)
                        {
                            var f = o as CoreWebView2File;
                            if (f != null) { result = f.Path; break; }
                        }
                    break;
                default:
                    result = null;
                    break;
            }
        }
        catch (Exception ex)
        {
            engine.Log("[shell] " + cmd + ": " + ex.Message);
            result = null;
        }
        if (id != null) web.CoreWebView2.ExecuteScriptAsync("window.__prongReply && window.__prongReply(" + json.Serialize(id) + ", " + json.Serialize(result) + ");");
    }

    static object Get(Dictionary<string, object> m, string key)
    {
        object v;
        return m.TryGetValue(key, out v) ? v : null;
    }

    /** Web and mail links in the default browser or mail program; nothing else leaves the window. */
    static bool OpenLink(string uri)
    {
        Uri u;
        if (string.IsNullOrEmpty(uri) || !Uri.TryCreate(uri, UriKind.Absolute, out u)) return false;
        if (u.Scheme != Uri.UriSchemeHttp && u.Scheme != Uri.UriSchemeHttps && u.Scheme != Uri.UriSchemeMailto) return false;
        Open(u.AbsoluteUri);
        return true;
    }

    static void Open(string target)
    {
        var psi = new ProcessStartInfo(target);
        psi.UseShellExecute = true;
        Process.Start(psi);
    }

    static void Reveal(string path)
    {
        if (string.IsNullOrEmpty(path)) return;
        string p = Path.GetFullPath(path.Replace('/', '\\'));
        Process.Start("explorer.exe", "/select,\"" + p + "\"");
    }

    // ---------- the window's place, kept between runs ----------

    void RestorePlacement()
    {
        StartPosition = FormStartPosition.Manual;
        Rectangle work = Screen.PrimaryScreen.WorkingArea;
        Size size = new Size(Math.Min(1440, work.Width - 40), Math.Min(900, work.Height - 40));
        Bounds = new Rectangle(work.X + (work.Width - size.Width) / 2, work.Y + (work.Height - size.Height) / 2, size.Width, size.Height);
        try
        {
            string[] p = File.ReadAllText(placementFile).Trim().Split(' ');
            var r = new Rectangle(int.Parse(p[0]), int.Parse(p[1]), int.Parse(p[2]), int.Parse(p[3]));
            foreach (Screen screen in Screen.AllScreens)
                if (screen.WorkingArea.IntersectsWith(r) && r.Width >= MinimumSize.Width && r.Height >= MinimumSize.Height) { Bounds = r; break; }
            if (p.Length > 4 && p[4] == "max") WindowState = FormWindowState.Maximized;
        }
        catch { }
    }

    void SavePlacement()
    {
        try
        {
            Rectangle r = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            File.WriteAllText(placementFile, r.X + " " + r.Y + " " + r.Width + " " + r.Height + (WindowState == FormWindowState.Maximized ? " max" : ""));
        }
        catch { }
    }
}

/** The Windows folder picker (IFileOpenDialog with FOS_PICKFOLDERS), modal to the Prong window. */
static class FolderPicker
{
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    class FileOpenDialog { }

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IFileDialog
    {
        [PreserveSig] int Show(IntPtr parent);
        void SetFileTypes(uint count, IntPtr specs);
        void SetFileTypeIndex(uint index);
        void GetFileTypeIndex(out uint index);
        void Advise(IntPtr events, out uint cookie);
        void Unadvise(uint cookie);
        void SetOptions(uint options);
        void GetOptions(out uint options);
        void SetDefaultFolder(IShellItem item);
        void SetFolder(IShellItem item);
        void GetFolder(out IShellItem item);
        void GetCurrentSelection(out IShellItem item);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void GetResult(out IShellItem item);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem
    {
        void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
        void GetParent(out IShellItem parent);
        void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    }

    const uint FOS_PICKFOLDERS = 0x20, FOS_FORCEFILESYSTEM = 0x40, FOS_PATHMUSTEXIST = 0x800;
    const uint SIGDN_FILESYSPATH = 0x80058000;
    const int CANCELLED = unchecked((int)0x800704C7);

    public static string Pick(IntPtr owner, string title, string okLabel)
    {
        var dialog = (IFileDialog)new FileOpenDialog();
        try
        {
            uint options;
            dialog.GetOptions(out options);
            dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
            if (!string.IsNullOrEmpty(title)) dialog.SetTitle(title);
            if (!string.IsNullOrEmpty(okLabel)) dialog.SetOkButtonLabel(okLabel);
            int hr = dialog.Show(owner);
            if (hr == CANCELLED) return null;
            Marshal.ThrowExceptionForHR(hr);
            IShellItem item;
            dialog.GetResult(out item);
            string path;
            item.GetDisplayName(SIGDN_FILESYSPATH, out path);
            Marshal.ReleaseComObject(item);
            return path;
        }
        finally
        {
            Marshal.ReleaseComObject(dialog);
        }
    }
}

static class Native
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int MessageBoxW(IntPtr hWnd, string text, string caption, uint type);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetSystemMenu(IntPtr hWnd, bool revert);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool AppendMenu(IntPtr menu, uint flags, IntPtr id, string text);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool EnableMenuItem(IntPtr menu, uint item, uint flags);
    [DllImport("user32.dll")] public static extern int TrackPopupMenu(IntPtr menu, uint flags, int x, int y, int reserved, IntPtr hWnd, IntPtr rect);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern int GetSystemMetricsForDpi(int index, uint dpi);
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hWnd, int attribute, ref int value, int size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    public struct NCCALCSIZE_PARAMS { public RECT rgrc0, rgrc1, rgrc2; public IntPtr lppos; }

    public static uint Dpi(IntPtr hWnd)
    {
        try { uint d = GetDpiForWindow(hWnd); return d == 0 ? 96u : d; }
        catch (EntryPointNotFoundException) { return 96; }
    }

    /** How far a maximized window reaches past the screen at the top: its resize frame and padding. */
    public static int FrameHeight(IntPtr hWnd)
    {
        uint dpi = Dpi(hWnd);
        try { return GetSystemMetricsForDpi(33 /* SM_CYSIZEFRAME */, dpi) + GetSystemMetricsForDpi(92 /* SM_CXPADDEDBORDER */, dpi); }
        catch (EntryPointNotFoundException) { return SystemInformation.FrameBorderSize.Height + 4; }
    }

    /** WM_NCCALCSIZE again, now: the frame without its caption. */
    public static void RefreshFrame(IntPtr hWnd)
    {
        SetWindowPos(hWnd, IntPtr.Zero, 0, 0, 0, 0, 0x0020 /* FRAMECHANGED */ | 0x0002 /* NOMOVE */ | 0x0001 /* NOSIZE */ | 0x0004 /* NOZORDER */ | 0x0010 /* NOACTIVATE */);
    }

    /** The frame in the page's colours: dark (Windows 10 2004 and later) for a dark bar, its border that colour (Windows 11). */
    public static void SetDarkFrame(IntPtr hWnd, Color bar)
    {
        int dark = bar.GetBrightness() < 0.5f ? 1 : 0;
        int border = bar.R | (bar.G << 8) | (bar.B << 16); // COLORREF
        try
        {
            DwmSetWindowAttribute(hWnd, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, ref dark, 4);
            DwmSetWindowAttribute(hWnd, 34 /* DWMWA_BORDER_COLOR */, ref border, 4);
        }
        catch (DllNotFoundException) { }
    }
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint length);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    public static bool Arm64
    {
        get
        {
            string a = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE") ?? "";
            string w = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITEW6432") ?? "";
            return a.Equals("ARM64", StringComparison.OrdinalIgnoreCase) || w.Equals("ARM64", StringComparison.OrdinalIgnoreCase);
        }
    }

    public static void SetDpiAwareness()
    {
        // per-monitor v2 (Windows 10 1703 and later): sharp text on every display, WebView2 scales itself
        try { if (SetProcessDpiAwarenessContext((IntPtr)(-4))) return; } catch (EntryPointNotFoundException) { }
        try { SetProcessDPIAware(); } catch { }
    }

    /**
     * The engine in a job that kills it when Prong's handle to the job closes, also when Prong.exe is killed. What
     * the engine starts (git, an editor, a terminal) breaks away silently: an editor opened from Prong stays open.
     */
    public static IntPtr KillOnCloseJob(Process p)
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return IntPtr.Zero;
        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = 0x2000 /* KILL_ON_JOB_CLOSE */ | 0x1000 /* SILENT_BREAKAWAY_OK */;
        if (!SetInformationJobObject(job, 9 /* JobObjectExtendedLimitInformation */, ref info, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))) || !AssignProcessToJobObject(job, p.Handle))
        {
            CloseHandle(job);
            return IntPtr.Zero;
        }
        return job;
    }

    /** A second launch brings the open Prong window to the front. */
    public static void ShowOtherInstance()
    {
        Process self = Process.GetCurrentProcess();
        foreach (Process p in Process.GetProcessesByName(self.ProcessName))
        {
            if (p.Id == self.Id || p.MainWindowHandle == IntPtr.Zero) continue;
            if (IsIconic(p.MainWindowHandle)) ShowWindow(p.MainWindowHandle, 9 /* SW_RESTORE */);
            SetForegroundWindow(p.MainWindowHandle);
            return;
        }
    }

    public static void Message(string text, bool error)
    {
        MessageBoxW(IntPtr.Zero, text, "Prong", error ? 0x10u : 0x40u);
    }

    public static bool Ask(string text)
    {
        return MessageBoxW(IntPtr.Zero, text, "Prong", 0x4u | 0x20u /* YESNO, QUESTION */) == 6 /* IDYES */;
    }
}
