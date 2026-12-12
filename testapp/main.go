// testapp is an HTTP service whose CPU, memory and latency per request are controllable,
// so that rightsizing and its performance impact can be reproduced.
//
// Env:
//
//	CPU_WORK_MS   busy-loop CPU time per request (default 5)
//	LATENCY_MS    extra sleep per request (default 0)
//	BASE_MEM_MIB  memory held for the lifetime of the process (default 32)
//	REQ_MEM_KIB   memory allocated (and touched) per request (default 0)
//	BG_CPU_MILLI  constant background CPU load in millicores (default 0)
package main

import (
	"fmt"
	"log"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"sync/atomic"
	"time"
)

func envInt(k string, def int) int {
	if v, err := strconv.Atoi(os.Getenv(k)); err == nil {
		return v
	}
	return def
}

var sink atomic.Uint64

// ballast is package-level so BASE_MEM_MIB stays resident for the process lifetime
// (a local slice would be collected once main blocks in ListenAndServe).
var ballast []byte

func burn(d time.Duration) {
	end := time.Now().Add(d)
	x := uint64(1)
	for time.Now().Before(end) {
		for i := 0; i < 1000; i++ {
			x = x*6364136223846793005 + 1442695040888963407
		}
	}
	sink.Add(x)
}

func touch(b []byte) {
	for i := 0; i < len(b); i += 4096 {
		b[i] = 1
	}
}

func main() {
	cpuWork := time.Duration(envInt("CPU_WORK_MS", 5)) * time.Millisecond
	latency := time.Duration(envInt("LATENCY_MS", 0)) * time.Millisecond
	reqMem := envInt("REQ_MEM_KIB", 0) * 1024
	bgMilli := envInt("BG_CPU_MILLI", 0)

	ballast = make([]byte, envInt("BASE_MEM_MIB", 32)<<20)
	touch(ballast)

	if bgMilli > 0 {
		go func() {
			// duty cycle over 100ms windows
			on := time.Duration(bgMilli) * 100 * time.Microsecond
			for {
				burn(on)
				time.Sleep(100*time.Millisecond - on)
			}
		}()
	}

	http.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("ok")) })
	http.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		if reqMem > 0 {
			b := make([]byte, reqMem)
			touch(b)
			defer runtime.KeepAlive(b)
		}
		burn(cpuWork)
		if latency > 0 {
			time.Sleep(latency)
		}
		fmt.Fprintln(w, "ok")
	})
	log.Println("listening on :8080")
	log.Fatal(http.ListenAndServe(":8080", nil))
}
