package main

// Split returns the first n jobs plus a priority marker, and the jobs left in the queue.
func Split(jobs []int, n int, marker int) (batch []int, rest []int) {
	if n > len(jobs) {
		n = len(jobs)
	}
	batch = jobs[:n]
	rest = jobs[n:]
	batch = append(batch, marker)
	return batch, rest
}
