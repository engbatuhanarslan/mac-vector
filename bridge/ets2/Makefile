CXX := clang++
CC := clang
CXXFLAGS := -std=c++17 -O2 -Wall -Wextra -fPIC -fvisibility=hidden
CFLAGS := -std=c11 -O2 -Wall -Wextra

.PHONY: all x86_64 harness clean

all: x86_64 harness

x86_64: macvector_ets2_bridge_x86_64.so

macvector_ets2_bridge_x86_64.so: ets2_bridge.cpp scs_telemetry_abi.h
	$(CXX) -arch x86_64 $(CXXFLAGS) -shared -install_name @rpath/macvector_ets2_bridge.so -o $@ ets2_bridge.cpp

harness: test_harness

test_harness: test_harness.c ets2_bridge.cpp scs_telemetry_abi.h
	$(CXX) $(CXXFLAGS) -c ets2_bridge.cpp -o ets2_bridge.o
	$(CC) $(CFLAGS) -c test_harness.c -o test_harness.o
	$(CXX) -o $@ test_harness.o ets2_bridge.o

clean:
	rm -f macvector_ets2_bridge_x86_64.so test_harness ets2_bridge.o test_harness.o
