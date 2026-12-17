package main

// Split returns the first n jobs plus a priority marker, and the jobs left in the queue.
func Split(jobs []int, n int, marker int) (batch []int, rest []int) {
	if n > len(jobs) {
		n = len(jobs)
	}
	batch = make([]int, 0, n+1)
	batch = append(batch, jobs[:n]...)
	rest = jobs[n:]
	batch = append(batch, marker)
	return batch, rest
}
