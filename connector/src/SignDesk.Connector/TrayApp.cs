using Microsoft.Extensions.Logging;
using SignDesk.Connector.Backend;
using SignDesk.Connector.LocalApi;
using SignDesk.Connector.Scanner;
using SignDesk.Connector.Settings;

namespace SignDesk.Connector.App;

/// <summary>The tray icon and everything behind it: scanner, local API and the link to the server.</summary>
internal sealed class TrayApp : ApplicationContext
{
    private readonly FileLogger _log = new();
    private readonly ConnectorSettings _settings = ConnectorSettings.Load();
    private readonly CaptureCoordinator _coordinator;
    private readonly NotifyIcon _tray;
    private readonly Control _ui = new();   // marshals background events onto the UI thread
    private readonly System.Windows.Forms.Timer _heartbeat = new() { Interval = 5 * 60 * 1000 };
    private readonly RegisteredWaitHandle _showWait;
    private readonly Icon _ready = AppIcons.Make(AppIcons.Ready), _warning = AppIcons.Make(AppIcons.Warning), _off = AppIcons.Make(AppIcons.Off);
    private LocalApiServer? _api;
    private MainForm? _form;

    public string? ApiProblem { get; private set; }
    public string ServerStatus { get; private set; } = "Not checked yet";
    public bool ServerOk { get; private set; }
    public ConnectorSettings Settings => _settings;
    public CaptureCoordinator Coordinator => _coordinator;
    public FileLogger Log => _log;

    public TrayApp(bool showWindow, EventWaitHandle show)
    {
        _ui.CreateControl();
        Autostart.Refresh();
        _coordinator = new CaptureCoordinator(new ZkFingerprintScanner());
        _coordinator.StatusChanged += i => _ui.BeginInvoke(() =>
        {
            _log.LogInformation(i.Connected ? "Scanner connected: {Model} {Serial}" : "Scanner not available: {Problem}", i.Connected ? i.Model : i.Problem, i.Serial);
            UpdateTray();
        });

        var menu = new ContextMenuStrip();
        menu.Items.Add("Open SignDesk Connector", null, (_, _) => ShowWindow());
        var auto = new ToolStripMenuItem("Start with Windows") { Checked = Autostart.Enabled, CheckOnClick = true };
        auto.CheckedChanged += (_, _) => Autostart.Enabled = auto.Checked;
        menu.Items.Add(auto);
        menu.Items.Add("Open log folder", null, (_, _) => System.Diagnostics.Process.Start("explorer.exe", FileLogger.Folder));
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Exit", null, (_, _) => ExitThread());
        menu.Opening += (_, _) => auto.Checked = Autostart.Enabled;

        _tray = new NotifyIcon { Icon = _off, Text = "SignDesk Connector", ContextMenuStrip = menu, Visible = true };
        _tray.DoubleClick += (_, _) => ShowWindow();

        _heartbeat.Tick += async (_, _) => await CheckServerAsync();
        _heartbeat.Start();
        _showWait = ThreadPool.RegisterWaitForSingleObject(show, (_, _) => _ui.BeginInvoke(ShowWindow), null, -1, false);

        _log.LogInformation("SignDesk Connector {Version} started", LocalApiServer.Version);
        _ = StartApiAsync();
        _ = CheckServerAsync();
        if (showWindow || !_settings.Paired) ShowWindow();
    }

    public async Task StartApiAsync()
    {
        if (_api is not null) await _api.DisposeAsync();
        _api = new LocalApiServer(_settings, _coordinator, CreateBackend, _log);
        try
        {
            await _api.StartAsync();
            ApiProblem = null;
            _log.LogInformation("Listening on http://127.0.0.1:{Port}", _api.Port);
        }
        catch (IOException e)
        {
            ApiProblem = $"Port {_settings.Port} is in use by another program. Close it or change the port.";
            _log.LogError(e, "Could not listen on port {Port}", _settings.Port);
            _api = null;
        }
        UpdateTray();
    }

    public BackendClient? CreateBackend()
    {
        var secret = _settings.GetSecret();
        return _settings.Paired && secret is not null ? new BackendClient(_settings.Server!, _settings.ConnectorId!, secret) : null;
    }

    public async Task CheckServerAsync()
    {
        using var backend = CreateBackend();
        if (backend is null)
        {
            ServerOk = false;
            ServerStatus = _settings.Paired ? "The connector key can't be read on this Windows account. Pair again." : "Not paired";
        }
        else
        {
            var r = await backend.CheckAsync();
            ServerOk = r.Ok;
            ServerStatus = r.Ok ? $"Connected (checked {DateTime.Now:HH:mm})" : r.Error ?? "Can't reach the server";
            if (!r.Ok) _log.LogWarning("Server check failed: {Error}", ServerStatus);
        }
        UpdateTray();
    }

    public void SettingsChanged()
    {
        _settings.Save();
        UpdateTray();
    }

    private void UpdateTray()
    {
        if (_ui.InvokeRequired) { _ui.BeginInvoke(UpdateTray); return; }
        var scanner = _coordinator.Info;
        var problem = ApiProblem ?? (!_settings.Paired ? "Not paired with SignDesk" : !ServerOk ? "Can't reach SignDesk" : !scanner.Connected ? "No scanner connected" : null);
        _tray.Icon = problem is null ? _ready : (ApiProblem is not null || !_settings.Paired) ? _off : _warning;
        var text = problem is null ? $"SignDesk Connector: ready ({scanner.Model})" : $"SignDesk Connector: {problem}";
        _tray.Text = text.Length > 63 ? text[..63] : text;
        _form?.RefreshStatus();
    }

    private void ShowWindow()
    {
        if (_form is null || _form.IsDisposed)
        {
            _form = new MainForm(this) { Icon = _ready };
            _form.FormClosed += (_, _) => _form = null;
        }
        _form.Show();
        if (_form.WindowState == FormWindowState.Minimized) _form.WindowState = FormWindowState.Normal;
        _form.Activate();
    }

    protected override void ExitThreadCore()
    {
        _log.LogInformation("SignDesk Connector stopped");
        _tray.Visible = false;
        _form?.Close();
        base.ExitThreadCore();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _showWait.Unregister(null);
            _heartbeat.Dispose();
            _api?.DisposeAsync().AsTask().Wait(TimeSpan.FromSeconds(3));
            _coordinator.Dispose();
            _tray.Dispose();
            _ui.Dispose();
            _ready.Dispose(); _warning.Dispose(); _off.Dispose();
        }
        base.Dispose(disposing);
    }
}
