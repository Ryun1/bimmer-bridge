using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

/// The native engine (ediabasd) reports libkline's reasons as reserved codes 9001-9008.
public class NativeErrorMapTests
{
    [Theory]
    [InlineData(NativeErrorCodes.NoDevice, ApiErrors.CableNotFound, 502)]
    [InlineData(NativeErrorCodes.Locked, ApiErrors.CableInUse, 409)]
    [InlineData(NativeErrorCodes.NotFtdi, ApiErrors.CableUnsupported, 502)]
    [InlineData(NativeErrorCodes.Permission, ApiErrors.CablePermission, 502)]
    [InlineData(NativeErrorCodes.GateRefused, ApiErrors.FrameRefused, 403)]
    [InlineData(NativeErrorCodes.NeedsCar, ApiErrors.NeedsCar, 409)]
    [InlineData(NativeErrorCodes.EchoMismatch, ApiErrors.EdiabasError, 502)]
    [InlineData(NativeErrorCodes.VariantChanged, ApiErrors.VariantChanged, 409)]
    public void NativeCode_MapsToBridgeError(int code, string expected, int status)
    {
        var f = EdiabasErrorMap.Failure(code, "x");
        Assert.Equal(expected, f.Error.Code);
        Assert.Equal(status, ApiErrors.Status(f.Error.Code));
        var details = Assert.IsType<EdiabasErrorDetails>(f.Error.Details);
        Assert.Equal(code, details.ErrorCode);
    }

    [Fact]
    public void NativeCodes_AreTheDocumentedNumbers()
    {
        Assert.Equal(9001, NativeErrorCodes.NoDevice);
        Assert.Equal(9002, NativeErrorCodes.Locked);
        Assert.Equal(9003, NativeErrorCodes.NotFtdi);
        Assert.Equal(9004, NativeErrorCodes.Permission);
        Assert.Equal(9005, NativeErrorCodes.GateRefused);
        Assert.Equal(9006, NativeErrorCodes.NeedsCar);
        Assert.Equal(9007, NativeErrorCodes.EchoMismatch);
        Assert.Equal(9008, NativeErrorCodes.VariantChanged);
    }

    [Fact]
    public void EchoMismatch_TellsTheUserToCheckTheSwitch()
    {
        var message = EdiabasErrorMap.Failure(NativeErrorCodes.EchoMismatch, "IFH-0003").Error.Message;
        Assert.Contains("(IFH-0003)", message);
        Assert.Contains("K-line", message);
        // A late echo after the cable was plugged in gave this at the car with everything in order,
        // and the request was sent: the model tells the user rather than repeating it.
        Assert.Contains("first read after the cable is plugged in", message);
        Assert.Contains("do not repeat it unless the user asks", message);
    }

    [Fact]
    public void VariantChanged_CarriesTheEnginesText()
    {
        var text = "CMD_IDENT is cmd_test1 on this car, but its job was checked against CMD_TEST2 (remembered from an earlier session). The job was not run. cmd_test1 is remembered now: run the same call once more.";
        Assert.Contains(text, EdiabasErrorMap.Failure(NativeErrorCodes.VariantChanged, text).Error.Message);
    }

    [Fact]
    public void Ifh0018_StillCableNotFound()
    {
        Assert.Equal(ApiErrors.CableNotFound, EdiabasErrorMap.Failure(28, "IFH-0018").Error.Code);
    }
}
