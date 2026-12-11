// Not upstream code.

namespace EdiabasLib.Native
{
    /// EdInterfaceObd on libkline. The only addition: the SGBD's communication parameters
    /// (xsetpar) are passed down to libkline, so its frame gate knows the concept. The line
    /// settings alone can't tell, because every K-line concept uses Protocol.Uart
    /// (EdInterfaceObd.cs:871).
    public sealed class KlineInterface : EdInterfaceObd
    {
        public KlineInterface(KlineTransport transport)
        {
            Transport = transport;
            transport.Bind(this);
        }

        public KlineTransport Transport { get; }

        public override uint[] CommParameter
        {
            get => base.CommParameter;
            set
            {
                // libkline judges the concept first. The base setter runs either way and starts the
                // comm thread; for a refused concept the transport is latched by then, so it
                // refuses the setter's line, DTR and RTS calls and the job fails IFH-0041.
                Transport.SetConcept(value);
                base.CommParameter = value;
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (!disposing)
            {
                // The finalizer of an interface nobody disposed. EdInterfaceObd's own finalizer
                // path stops the comm thread, which is static (EdInterfaceObd.cs:125): it belongs
                // to whichever interface is live, and one caught between `new Thread` and Start
                // throws on Join and kills the process. Close only this interface's own port.
                Transport?.Dispose();
                return;
            }
            base.Dispose(disposing);
            Transport.Dispose();
        }
    }
}
