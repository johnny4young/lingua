package main

import (
	"reflect"
	"testing"
)

func TestSplitKeepsRest(t *testing.T) {
	queue := []int{1, 2, 3, 4, 5}
	batch, rest := Split(queue, 2, -1)
	if !reflect.DeepEqual(batch, []int{1, 2, -1}) {
		t.Fatalf("batch = %v", batch)
	}
	if !reflect.DeepEqual(rest, []int{3, 4, 5}) {
		t.Fatalf("rest = %v", rest)
	}
	if !reflect.DeepEqual(queue, []int{1, 2, 3, 4, 5}) {
		t.Fatalf("queue mutated: %v", queue)
	}
}

func TestSplitWholeQueue(t *testing.T) {
	batch, rest := Split([]int{7, 8}, 5, 0)
	if !reflect.DeepEqual(batch, []int{7, 8, 0}) || len(rest) != 0 {
		t.Fatalf("batch = %v rest = %v", batch, rest)
	}
}
