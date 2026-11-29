using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

/// <summary>/health's <c>remoteShells</c>: which remote shells are among the running processes.</summary>
public class RemoteShellsTests
{
    [Fact]
    public void ProcessNames_AreSshdAndItsSessions()
    {
        Assert.Equal(["sshd", "sshd-session"], RemoteShells.ProcessNames);
    }

    /// <summary>OpenSSH 9.8 and later run each session as <c>sshd-session.exe</c>, which can
    /// outlive <c>Stop-Service sshd</c>.</summary>
    [Fact]
    public void Among_FindsASessionLeftAfterSshdStopped()
    {
        Assert.Equal(["sshd-session"], RemoteShells.Among(["explorer", "sshd-session.exe"]));
        Assert.Equal(["sshd", "sshd-session"], RemoteShells.Among(["SSHD-SESSION", "sshd.exe"]));
    }

    [Fact]
    public void Among_IgnoresCaseAndExe_AndNamesEachOnce()
    {
        Assert.Equal(["sshd"], RemoteShells.Among(["svchost", "SSHD.exe", "sshd"]));
    }

    [Fact]
    public void Among_NoShell_IsEmpty()
    {
        Assert.Empty(RemoteShells.Among(["explorer"]));
        Assert.Empty(RemoteShells.Among([]));
    }

    [Theory]
    [InlineData("sshd-sessions")]
    [InlineData("xsshd")]
    [InlineData("sshd.exe.exe")]
    [InlineData("ssh")]
    public void Among_OnlyTheWholeName(string name)
    {
        Assert.Empty(RemoteShells.Among([name]));
    }
}
