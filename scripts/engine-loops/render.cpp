// Renders seamless engine loops from the Firing Order simulation (MIT, github.com/Meenic/firing-order).
// Built and run by scripts/generateEngineLoops.mjs; see there for what the loops are for.
//
//   render <engine number, 1-based> <steps> <output prefix>
//
// Writes <prefix>_{on,off}_<step>.wav and prints the manifest entry as JSON.
#define FIRING_ORDER_NO_APP
#include "firing-order.cpp"

constexpr double LOOP_SECONDS = 1.6;
constexpr int PAD = RATE / 20;        // wrapped audio either side of the loop, so lossy encoding can't spoil the seam
constexpr int FADE = RATE / 8;

// One averaged engine cycle, normalised, so loops at different revs can be compared.
constexpr int BINS = 720;
static std::vector<double> averageCycle(const std::vector<float>& x, int frames, int cycles) {
    std::vector<double> bins(BINS), count(BINS);
    for (int n = 0; n < frames; ++n) {
        const int b = int(double(n) * cycles / frames * BINS) % BINS;
        bins[b] += x[2 * n] + x[2 * n + 1]; ++count[b];
    }
    double power = 1e-12;
    for (int b = 0; b < BINS; ++b) { bins[b] /= std::max(1.0, count[b]); power += bins[b] * bins[b]; }
    for (double& v : bins) v /= std::sqrt(power);
    return bins;
}

int main(int argc, char** argv) {
    if (argc != 4) return 1;
    flushDenormals();
    EngineSpec spec = makeEngines().at(std::atoi(argv[1]) - 1);
    const int steps = std::atoi(argv[2]);
    const std::string prefix = argv[3];
    spec.crackle = 0;                 // a pop baked into a loop would repeat like a metronome

    struct Loop { std::string name; double rpm; int frames; std::vector<float> pcm; std::vector<double> cycle; };
    std::vector<Loop> loops;
    const double top = spec.redline * 0.98;

    for (int on = 1; on >= 0; --on) for (int i = 0; i < steps; ++i) {
        // Nudge the rpm so a whole number of engine cycles is a whole number of samples.
        double rpm = spec.idle * std::pow(top / spec.idle, i / double(steps - 1));
        const double cycle = RATE * 120.0 / rpm;
        const int cycles = std::max(1, int(std::lround(LOOP_SECONDS * RATE / cycle)));
        const int L = int(std::lround(cycles * cycle));
        rpm = cycles * RATE * 120.0 / L;

        Engine e(spec); Studio st;
        e.setCold(0); e.warmStart(); e.hold(rpm, on);
        // Settle for whole loops, so every recording starts at the same crank angle.
        std::vector<float> settle(2 * L), x(2 * (L + FADE)), out(2 * (L + 2 * PAD));
        st.render(e, settle.data(), L); st.render(e, settle.data(), L);
        st.render(e, x.data(), L + FADE);

        // Fade the start in from what follows the end.
        for (int n = 0; n < FADE; ++n) for (int c = 0; c < 2; ++c) {
            const float w = float(n) / FADE;
            x[2 * n + c] = x[2 * n + c] * w + x[2 * (n + L) + c] * (1 - w);
        }

        // The exhaust's delay is fixed in time, so its crank angle drifts with revs and
        // neighbours would partly cancel when blended. Turn this loop to line up with
        // the one below it and, off the gas, with its on-gas twin.
        std::vector<double> cyc = averageCycle(x, L, cycles), target(BINS);
        if (i > 0) for (int b = 0; b < BINS; ++b) target[b] += loops.back().cycle[b];
        if (!on)   for (int b = 0; b < BINS; ++b) target[b] += loops[i].cycle[b];
        int turn = 0; double best = -1e9;
        for (int t = 0; t < BINS; ++t) {
            double match = 0;
            for (int b = 0; b < BINS; ++b) match += cyc[(b + t) % BINS] * target[b];
            if (match > best) { best = match; turn = t; }
        }
        std::rotate(cyc.begin(), cyc.begin() + turn, cyc.end());
        const int shift = int(std::lround(turn * cycle / BINS));

        for (int n = 0; n < L + 2 * PAD; ++n) for (int c = 0; c < 2; ++c)
            out[2 * n + c] = x[2 * ((n - PAD + shift + L) % L) + c];
        loops.push_back({std::string(on ? "on_" : "off_") + std::to_string(i), rpm, L, out, cyc});
    }

    // One gain for the whole engine: the level differences between loops are part of the sound.
    float peak = 0;
    for (auto& l : loops) for (float v : l.pcm) peak = std::max(peak, std::fabs(v));
    std::printf("{\"idle\":%.0f,\"redline\":%.0f,\"loops\":[", spec.idle, spec.redline);
    for (size_t k = 0; k < loops.size(); ++k) {
        for (float& v : loops[k].pcm) v *= 0.9f / peak;
        WavWriter w;
        if (!w.open(prefix + "_" + loops[k].name + ".wav")) return 1;
        w.write(loops[k].pcm.data(), loops[k].pcm.size()); w.close();
        if (int(k) < steps)           // on and off share rpm and length
            std::printf("%s{\"rpm\":%.3f,\"start\":%.6f,\"end\":%.6f}", k ? "," : "", loops[k].rpm,
                        PAD / double(RATE), (PAD + loops[k].frames) / double(RATE));
    }
    std::puts("]}");
}
