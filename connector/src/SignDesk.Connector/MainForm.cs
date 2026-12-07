using SignDesk.Connector.Settings;

namespace SignDesk.Connector.App;

/// <summary>Status, pairing and settings, built in code (no designer files).</summary>
internal sealed class MainForm : Form
{
    private readonly TrayApp _app;
    private readonly Label _scanner = new() { AutoSize = true, MaximumSize = new Size(520, 0) };
    private readonly Label _server = new() { AutoSize = true, MaximumSize = new Size(520, 0) };
    private readonly Label _api = new() { AutoSize = true, MaximumSize = new Size(520, 0), ForeColor = Color.DimGray };
    private readonly TextBox _code = new() { Multiline = true, Height = 54, Width = 520, ScrollBars = ScrollBars.Vertical, PlaceholderText = "Paste the pairing code from SignDesk → Admin → Connectors" };
    private readonly TextBox _origins = new() { Multiline = true, Height = 54, Width = 520, ScrollBars = ScrollBars.Vertical };
    private readonly NumericUpDown _port = new() { Minimum = 1024, Maximum = 65535, Width = 90 };
    private readonly CheckBox _autostart = new() { Text = "Start with Windows", AutoSize = true };
    private readonly ListBox _activity = new() { Width = 520, Height = 110, HorizontalScrollbar = true, IntegralHeight = false };
    private readonly Button _pair = new() { Text = "Pair", AutoSize = true };
    private readonly Button _test = new() { Text = "Test connection", AutoSize = true };
    private readonly Button _unpair = new() { Text = "Unpair", AutoSize = true };

    public MainForm(TrayApp app)
    {
        _app = app;
        Text = "SignDesk Connector";
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        Font = new Font("Segoe UI", 9f);

        var root = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, Padding = new Padding(16), WrapContents = false };
        Controls.Add(root);

        root.Controls.Add(Heading("Fingerprint scanner"));
        root.Controls.Add(_scanner);
        root.Controls.Add(Heading("SignDesk server"));
        root.Controls.Add(_server);
        root.Controls.Add(_code);
        root.Controls.Add(Row(_pair, _test, _unpair));
        root.Controls.Add(Heading("Settings"));
        root.Controls.Add(new Label { Text = "Other web addresses allowed to use the scanner, one per line (the paired server is always allowed):", AutoSize = true, MaximumSize = new Size(520, 0) });
        root.Controls.Add(_origins);
        var save = new Button { Text = "Save settings", AutoSize = true };
        root.Controls.Add(Row(new Label { Text = "Local port", AutoSize = true, Padding = new Padding(0, 6, 0, 0) }, _port, _autostart, save));
        root.Controls.Add(_api);
        root.Controls.Add(Heading("Recent activity"));
        root.Controls.Add(_activity);
        root.Controls.Add(new Label
        {
            Text = "The connector sends each fingerprint straight to SignDesk for the document being signed and keeps no copy. "
                 + "It doesn't identify people or compare fingerprints.",
            AutoSize = true, MaximumSize = new Size(520, 0), ForeColor = Color.DimGray, Padding = new Padding(0, 8, 0, 0),
        });

        _origins.Text = string.Join(Environment.NewLine, app.Settings.ExtraOrigins);
        _port.Value = app.Settings.Port;
        _autostart.Checked = Autostart.Enabled;

        _pair.Click += async (_, _) => await PairAsync();
        _test.Click += async (_, _) => { _test.Enabled = false; await _app.CheckServerAsync(); _test.Enabled = true; };
        _unpair.Click += (_, _) =>
        {
            if (MessageBox.Show(this, "Unpair this connector? Signing pages will not be able to use the scanner until it is paired again.", Text,
                    MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
            _app.Settings.Unpair();
            _app.SettingsChanged();
            _ = _app.CheckServerAsync();
        };
        save.Click += async (_, _) => await SaveAsync();
        _autostart.CheckedChanged += (_, _) => Autostart.Enabled = _autostart.Checked;
        _app.Log.Logged += OnLogged;
        FormClosed += (_, _) => _app.Log.Logged -= OnLogged;
        RefreshStatus();
    }

    private static Label Heading(string text) => new() { Text = text, AutoSize = true, Font = new Font("Segoe UI Semibold", 10.5f), Padding = new Padding(0, 10, 0, 2) };

    private static FlowLayoutPanel Row(params Control[] items)
    {
        var p = new FlowLayoutPanel { AutoSize = true, FlowDirection = FlowDirection.LeftToRight, WrapContents = false, Margin = new Padding(0, 4, 0, 0) };
        p.Controls.AddRange(items);
        return p;
    }

    private void OnLogged(string line)
    {
        if (IsDisposed) return;
        BeginInvoke(() =>
        {
            _activity.Items.Insert(0, line);
            while (_activity.Items.Count > 50) _activity.Items.RemoveAt(_activity.Items.Count - 1);
        });
    }

    public void RefreshStatus()
    {
        if (IsDisposed) return;
        if (InvokeRequired) { BeginInvoke(RefreshStatus); return; }
        var i = _app.Coordinator.Info;
        _scanner.Text = i.Connected
            ? $"● Connected: {i.Model}{(i.Serial is null ? "" : $", serial {i.Serial}")} ({i.Width} × {i.Height}){(_app.Coordinator.Busy ? "  — capturing…" : "")}"
            : $"○ {i.Problem ?? "No fingerprint scanner connected"}";
        _scanner.ForeColor = i.Connected ? AppIcons.Ready : AppIcons.Warning;

        var s = _app.Settings;
        _server.Text = s.Paired ? $"Paired with {s.Server}\nConnector {s.ConnectorId}\n{_app.ServerStatus}" : "Not paired yet. An admin creates a pairing code in SignDesk → Admin → Connectors.";
        _server.ForeColor = s.Paired && _app.ServerOk ? AppIcons.Ready : s.Paired ? AppIcons.Warning : SystemColors.ControlText;
        _pair.Text = s.Paired ? "Pair again" : "Pair";
        _unpair.Enabled = _test.Enabled = s.Paired;
        _api.Text = _app.ApiProblem ?? $"Signing pages reach the connector at http://127.0.0.1:{s.Port} (this PC only).";
        _api.ForeColor = _app.ApiProblem is null ? Color.DimGray : AppIcons.Warning;
    }

    private async Task PairAsync()
    {
        PairingCode code;
        try { code = PairingCode.Parse(_code.Text); }
        catch (FormatException e) { MessageBox.Show(this, e.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning); return; }

        _pair.Enabled = false;
        using (var check = new Backend.BackendClient(code.Server, code.Id, code.Secret))
        {
            var r = await check.CheckAsync();
            _pair.Enabled = true;
            if (!r.Ok)
            {
                MessageBox.Show(this, $"Pairing failed: {r.Error}", Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
        }
        _app.Settings.Pair(code);
        _app.SettingsChanged();
        _code.Clear();
        await _app.CheckServerAsync();
        MessageBox.Show(this, $"Paired with {code.Server}. Signing pages from that server can now use the scanner.", Text, MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    private async Task SaveAsync()
    {
        var lines = _origins.Lines.Select(l => l.Trim()).Where(l => l.Length > 0).ToList();
        var bad = lines.Where(l => ConnectorSettings.NormaliseOrigin(l) is null).ToList();
        if (bad.Count > 0)
        {
            MessageBox.Show(this, $"Not a web address: {string.Join(", ", bad)}\nUse the form https://sign.example.com", Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        _app.Settings.ExtraOrigins = lines.Select(l => ConnectorSettings.NormaliseOrigin(l)!).Distinct().ToList();
        var portChanged = _app.Settings.Port != (int)_port.Value;
        _app.Settings.Port = (int)_port.Value;
        _app.SettingsChanged();
        if (portChanged) await _app.StartApiAsync();
        MessageBox.Show(this, portChanged ? "Saved. Signing pages must use the new port too (set it in SignDesk's server settings)." : "Saved.", Text);
    }
}
