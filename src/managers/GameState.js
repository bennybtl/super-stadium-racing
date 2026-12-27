/** Added to a truck's race time when it finishes without taking the track's joker. */
export const JOKER_PENALTY_MS = 30_000;

/**
 * GameState - Centralized game state management
 */
export class GameState {
  constructor(maxBoosts = 5) {
    this.maxBoosts = maxBoosts;
    this.checkpointCount = 0;
    this.lapCount = 0;
    this.lastCheckpointPassed = 0; // Start at 0 so first checkpoint (1) is next
    this.boostCount = maxBoosts;
    this.lapTimes = []; // Array of lap times in milliseconds
    this.raceFinished = false;
    this.totalRaceTime = 0;
    this.jokerPenaltyMs = 0; // included in totalRaceTime
    this.fastestLap = null; // ms, or null if no laps completed
  }

  incrementCheckpoint(checkpointIndex) {
    this.checkpointCount++;
    this.lastCheckpointPassed = checkpointIndex;
    return this.checkpointCount;
  }

  completeLap(lapTime) {
    this.lapCount++;
    this.checkpointCount = 0;
    this.lastCheckpointPassed = 0; // Reset to 0 so first checkpoint (1) is next
    if (lapTime !== undefined) {
      this.lapTimes.push(lapTime);
      if (this.fastestLap === null || lapTime < this.fastestLap) {
        this.fastestLap = lapTime;
      }
    }
    return this.lapCount;
  }

  /** `totalTime` includes the penalty; null = did not finish. */
  finishRace(totalTime, jokerPenaltyMs = 0) {
    this.raceFinished = true;
    this.totalRaceTime = totalTime ?? null;
    this.jokerPenaltyMs = jokerPenaltyMs;
  }

  reset() {
    this.checkpointCount = 0;
    this.lapCount = 0;
    this.lastCheckpointPassed = 0;
    this.boostCount = this.maxBoosts;
    this.lapTimes = [];
    this.raceFinished = false;
    this.totalRaceTime = 0;
    this.jokerPenaltyMs = 0;
    this.fastestLap = null;
  }

  useBoost() {
    if (this.boostCount > 0) {
      this.boostCount--;
      return true;
    }
    return false;
  }
}
