# Third-party libraries

## libusb

The packaged engine includes libusb 1.0 as a separate, unmodified shared
library in `backend/macvector-engine/_internal/`, inside the app's resources folder
(`Contents/Resources` on macOS, `resources` on Linux and Windows). It is used for
gs_usb and CANalyst-II adapters.

- macOS: `libusb-1.0.dylib`
- Linux: `libusb-1.0.so.0`, from the Ubuntu package `libusb-1.0-0`
- Windows: `libusb-1.0.dll`, from the libusb 1.0.30 release (MinGW64 build)

- Licence: GNU Lesser General Public License 2.1 or later, see `libusb-LGPL-2.1.txt`
- Source: https://github.com/libusb/libusb
- You can replace the file with your own compatible build. Changing it breaks the
  signature of a signed app, so sign the app again afterwards.

## libudev (Linux only)

libusb uses it to find adapters. The packaged engine includes `libudev.so.1` as a separate,
unmodified shared library from the Ubuntu package `libudev1`, in the same folder as libusb.

- Licence: GNU Lesser General Public License 2.1 or later, the same text as in `libusb-LGPL-2.1.txt`
- Source: https://github.com/systemd/systemd
- You can replace the file with your own compatible build.
