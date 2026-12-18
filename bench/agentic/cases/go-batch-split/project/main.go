package main

import "fmt"

func main() {
	queue := []int{101, 102, 103, 104, 105}
	batch, rest := Split(queue, 2, -1)
	fmt.Println("batch:", batch)
	fmt.Println("rest:", rest)
}
