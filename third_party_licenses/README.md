# Third-party libraries

## libusb

The packaged engine includes libusb 1.0 as a separate, unmodified shared
library: `Contents/Resources/backend/macvector-engine/_internal/libusb-1.0.dylib`.
It is used for gs_usb and CANalyst-II adapters.

- Licence: GNU Lesser General Public License 2.1 or later, see `libusb-LGPL-2.1.txt`
- Source: https://github.com/libusb/libusb
- You can replace the file with your own compatible build. Changing it breaks the
  signature of a signed app, so sign the app again afterwards.
