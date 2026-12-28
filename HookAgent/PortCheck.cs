using System.Net;
using System.Net.NetworkInformation;

namespace HookAgent;

public static class PortCheck
{
    /// <summary>
    /// Asks the operating system whether any program on this computer listens on the TCP port, without connecting.
    /// Returns true when the question cannot be answered, so the caller tries to connect. Never throws.
    /// </summary>
    /// <param name="port">The TCP port.</param>
    /// <param name="getListeners">Replaces the operating system's list in tests.</param>
    public static bool IsListening(int port, Func<IPEndPoint[]>? getListeners = null)
    {
        try
        {
            getListeners ??= () => IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners();
            return getListeners().Any(listener => listener.Port == port);
        }
        catch (Exception)
        {
            return true;
        }
    }
}
