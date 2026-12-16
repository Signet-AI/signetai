----------------------- MODULE WorkspaceOrdering -----------------------
EXTENDS Naturals, Integers, Sequences, FiniteSets, TLC
CONSTANTS MaxTime, MaxEpoch, Capacity, ForegroundBurst, MetadataBurst
VARIABLE s
vars == <<s>>
Min(a, b) == IF a < b THEN a ELSE b
Jobs == {"first", "retry", "read"}
Owners == {"a", "b"}
Lane(j) == CASE j = "first" -> "write" [] j = "retry" -> "verify" [] OTHER -> "read"
Class(j) == IF j = "retry" THEN "maintenance" ELSE "foreground"
Metadata(j) == j = "read"
Mutating(j) == Lane(j) # "read"
Live(j) == s.jobs[j].phase \in {"queued", "running", "committed"}
Admitted == {j \in Jobs : s.jobs[j].admitted}
Queued == {j \in Jobs : s.jobs[j].phase = "queued"}
Foreground == SelectSeq(s.queue, LAMBDA j: Class(j) = "foreground")
Maintenance == SelectSeq(s.queue, LAMBDA j: Class(j) = "maintenance")
Meta == SelectSeq(Foreground, LAMBDA j: Metadata(j))
Corpus == SelectSeq(Foreground, LAMBDA j: ~Metadata(j))
NextForeground == IF Len(Meta) > 0 /\ (s.metaBurst < MetadataBurst \/ Len(Corpus) = 0)
                  THEN Head(Meta) ELSE Head(Corpus)
Hold == Len(Foreground) = 0 /\ Len(Maintenance) > 0
        /\ s.now - s.lastMaintenance < 2 /\ s.now - s.lastForeground < 1
NextJob == IF Len(Foreground) > 0 /\ (Len(Maintenance) = 0 \/ s.fgBurst < ForegroundBurst)
           THEN NextForeground ELSE IF Len(Maintenance) > 0 THEN Head(Maintenance) ELSE "none"
Remove(q, j) == SelectSeq(q, LAMBDA x: x # j)
Init == s = [lock |-> {}, owner |-> "none", epoch |-> 0, now |-> 0,
             jobs |-> [j \in Jobs |-> [phase |-> "new", admitted |-> FALSE, ends |-> 0,
                       cancel |-> FALSE, committed |-> FALSE, outcome |-> "none", epoch |-> 0,
                       floor |-> 0, observed |-> 0, commitEpoch |-> 0, fenceEpoch |-> 0,
                       validated |-> FALSE]],
             queue |-> <<>>, active |-> "none", fgBurst |-> 0, metaBurst |-> 0,
             lastForeground |-> -1, lastMaintenance |-> 0,
             applications |-> 0, stored |-> FALSE, durable |-> 0, acknowledged |-> 0,
             classification |-> "public", leaked |-> FALSE]
Acquire(o) == /\ s.lock = {} /\ s.epoch < MaxEpoch
              /\ s' = [s EXCEPT !.lock = {o}, !.owner = o, !.epoch = @ + 1]
Release == /\ s.lock # {}
           /\ s' = [s EXCEPT !.lock = {}, !.owner = "none"]
Admit(j) == /\ s.jobs[j].phase = "new" /\ s.owner # "none" /\ s.now < MaxTime
            /\ Cardinality({k \in Jobs : Live(k) /\ Class(k) = Class(j)}) < Capacity
            /\ s' = [s EXCEPT !.jobs[j].phase = "queued", !.jobs[j].admitted = TRUE,
                      !.jobs[j].floor = s.acknowledged, !.queue = Append(@, j)]
Start == /\ s.active = "none" /\ Len(s.queue) > 0 /\ ~Hold /\ s.owner # "none"
         /\ LET j == NextJob IN
            s' = [s EXCEPT !.active = j, !.queue = Remove(@, j),
                  !.jobs[j].phase = "running", !.jobs[j].epoch = s.epoch,
                  !.fgBurst = IF Class(j) = "maintenance" THEN 0 ELSE Min(@ + 1, ForegroundBurst),
                  !.metaBurst = IF Class(j) = "maintenance" THEN @ ELSE IF Metadata(j) THEN Min(@ + 1, MetadataBurst) ELSE 0,
                  !.lastMaintenance = IF Class(j) = "maintenance" THEN s.now ELSE @]
Cancel(j) == /\ Live(j) /\ ~s.jobs[j].cancel
             /\ s' = [s EXCEPT !.jobs[j].cancel = TRUE]
PrepareCommit == /\ s.active # "none"
                 /\ LET j == s.active IN
                    /\ s.jobs[j].phase = "running" /\ Mutating(j) /\ ~s.jobs[j].cancel
                    /\ ~s.jobs[j].validated /\ s.now < MaxTime - 1
                    /\ s.owner # "none" /\ s.jobs[j].epoch = s.epoch
                    /\ s' = [s EXCEPT !.jobs[j].validated = TRUE]
SoftTimeout(j) == /\ Live(j) /\ s.now >= MaxTime - 1 /\ ~s.jobs[j].cancel
                  /\ s' = [s EXCEPT !.jobs[j].cancel = TRUE]
Commit == /\ s.active # "none"
          /\ LET j == s.active IN
             /\ s.jobs[j].phase = "running" /\ Mutating(j) /\ s.jobs[j].validated
             /\ s.now < MaxTime /\ s.owner # "none" /\ s.jobs[j].epoch = s.epoch
             /\ s' = [s EXCEPT !.jobs[j].phase = "committed", !.jobs[j].committed = TRUE,
                       !.jobs[j].commitEpoch = s.jobs[j].epoch, !.jobs[j].fenceEpoch = s.epoch,
                       !.applications = IF s.stored THEN @ ELSE @ + 1,
                       !.durable = IF s.stored THEN @ ELSE @ + 1, !.stored = TRUE]
Finish == /\ s.active # "none"
          /\ LET j == s.active IN
             /\ s.jobs[j].phase \in {"running", "committed"}
             /\ (s.jobs[j].committed \/ ~Mutating(j) \/ s.jobs[j].cancel \/ s.now = MaxTime
                 \/ s.jobs[j].epoch # s.epoch \/ s.owner = "none")
             /\ s' = [s EXCEPT !.active = "none", !.jobs[j].phase = "done", !.jobs[j].ends = @ + 1,
                       !.jobs[j].outcome = IF s.jobs[j].committed THEN "completed"
                           ELSE IF Lane(j) = "read" /\ s.now >= MaxTime - 1 THEN "timed_out"
                           ELSE IF s.jobs[j].cancel THEN "cancelled"
                           ELSE IF s.now = MaxTime THEN "timed_out"
                           ELSE IF Mutating(j) THEN "failed" ELSE "completed",
                       !.jobs[j].observed = s.durable,
                       !.acknowledged = IF s.jobs[j].committed THEN s.durable ELSE @,
                       !.lastForeground = IF Class(j) = "foreground" THEN s.now ELSE @]
ExpireQueued(j) == /\ s.jobs[j].phase = "queued" /\ (s.now >= MaxTime - 1 \/ s.jobs[j].cancel)
                   /\ s' = [s EXCEPT !.queue = Remove(@, j), !.jobs[j].phase = "done", !.jobs[j].ends = @ + 1,
                             !.jobs[j].outcome = IF s.jobs[j].cancel THEN "cancelled" ELSE "timed_out"]
OwnerDied == /\ s.owner # "none"
             /\ s' = [s EXCEPT !.lock = {}, !.owner = "none", !.active = "none", !.queue = <<>>,
                       !.jobs = [j \in Jobs |-> IF Live(j)
                           THEN [s.jobs[j] EXCEPT !.phase = "done", !.ends = @ + 1,
                                 !.outcome = IF s.jobs[j].committed THEN "completed" ELSE "owner_died"]
                           ELSE s.jobs[j]]]
HardTimeout == /\ s.active # "none" /\ s.now = MaxTime /\ OwnerDied
Tick == /\ s.now < MaxTime /\ s' = [s EXCEPT !.now = @ + 1]
BeginClassification == /\ s.classification = "public" /\ s' = [s EXCEPT !.classification = "applying"]
ApplyClassification == /\ s.classification = "applying" /\ s' = [s EXCEPT !.classification = "classified"]
ReadAudience(audience) == /\ audience \in {"inside", "outside"}
                         /\ LET readable == s.classification = "public" \/ audience = "inside" IN
                            s' = [s EXCEPT !.leaked = @ \/ (readable /\ audience = "outside" /\ s.classification # "public")]
Next == (\E o \in Owners: Acquire(o)) \/ Release \/ (\E j \in Jobs: Admit(j) \/ Cancel(j) \/ ExpireQueued(j) \/ SoftTimeout(j))
        \/ Start \/ PrepareCommit \/ Commit \/ Finish \/ OwnerDied \/ HardTimeout \/ Tick \/ BeginClassification \/ ApplyClassification
        \/ (\E a \in {"inside", "outside"}: ReadAudience(a))
Spec == Init /\ [][Next]_vars /\ WF_vars(Tick) /\ WF_vars(Finish)
        /\ (\A j \in Jobs: WF_vars(ExpireQueued(j)))
OneOwnerPerWorkspace == Cardinality(s.lock) <= 1 /\ (s.owner = "none" <=> s.lock = {})
NoCommittedJobReportedCancelled == \A j \in Jobs: s.jobs[j].committed => s.jobs[j].outcome # "cancelled"
NoCancelledJobCommits == \A j \in Jobs: s.jobs[j].outcome = "cancelled" => ~s.jobs[j].committed
EveryAdmittedJobEndsExactlyOnce == \A j \in Jobs: s.jobs[j].ends <= 1
                                 /\ (s.jobs[j].phase = "done" <=> s.jobs[j].ends = 1)
                                 /\ (s.jobs[j].ends = 1 => s.jobs[j].admitted)
EveryAdmittedJobEventuallyEnds == \A j \in Jobs: s.jobs[j].admitted ~> (s.jobs[j].ends = 1)
ClassificationVisibility == ~s.leaked
HistoryLinearizableAcrossHandoff == s.applications <= 1 /\ s.durable = s.applications
    /\ s.acknowledged <= s.durable
    /\ (\A j \in Jobs: s.jobs[j].committed => s.jobs[j].commitEpoch = s.jobs[j].fenceEpoch)
    /\ (\A j \in Jobs: s.jobs[j].phase = "done" /\ Lane(j) = "read" /\ s.jobs[j].outcome = "completed"
                       => s.jobs[j].observed >= s.jobs[j].floor)
=============================================================================
