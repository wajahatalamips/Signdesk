namespace SignDesk.Connector.App;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        // One connector per Windows user: a second start just opens the first one's window.
        using var single = new Mutex(true, @"Local\SignDesk.Connector", out var first);
        if (!first)
        {
            using var signal = EventWaitHandle.OpenExisting(@"Local\SignDesk.Connector.Show");
            signal.Set();
            return 0;
        }

        ApplicationConfiguration.Initialize();
        using var show = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\SignDesk.Connector.Show");
        using var app = new TrayApp(showWindow: !args.Contains("--background"), show);
        Application.Run(app);
        return 0;
    }
}
