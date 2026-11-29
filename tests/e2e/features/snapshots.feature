@extended-api
Feature: Snapshot management
  As a CLI user
  I want to manage entity snapshots
  So that I can save and restore entity state

  Scenario: List snapshots when none exist
    Given I am logged in
    When I run `geonic snapshots list`
    Then the exit code should be 0

  Scenario: Create a snapshot
    Given I am logged in
    When I run `geonic snapshots create`
    Then the exit code should be 0
    And the output should contain "Snapshot created."

  Scenario: List snapshots after creation
    Given I am logged in
    And I run `geonic snapshots create`
    And I run `geonic snapshots list --format json`
    And I save the ID from the JSON output
    Then the exit code should be 0

  Scenario: Get a snapshot by ID
    Given I am logged in
    And I run `geonic snapshots create`
    And I run `geonic snapshots list --format json`
    And I save the ID from the JSON output
    When I run `geonic snapshots get $ID` replacing ID
    Then the exit code should be 0
    And stdout should be valid JSON

  Scenario: Delete a snapshot
    Given I am logged in
    And I run `geonic snapshots create`
    And I run `geonic snapshots list --format json`
    And I save the ID from the JSON output
    When I run `geonic snapshots delete $ID` replacing ID
    Then the exit code should be 0
    And the output should contain "Snapshot deleted."

  Scenario: Clone a snapshot
    Given I am logged in
    And I run `geonic snapshots create`
    And I run `geonic snapshots list --format json`
    And I save the ID from the JSON output
    When I run `geonic snapshots clone $ID` replacing ID
    Then the exit code should be 0

  Scenario: Create a frozen-view snapshot with --query
    Given I am logged in
    When I run `geonic snapshots create --query '{entities:[{type:"Room"}]}' --lifetime PT1H`
    Then the exit code should be 0
    And the output should contain "Snapshot accepted"

  Scenario: Frozen-view options require --query
    Given I am logged in
    When I run `geonic snapshots create --lifetime PT1H`
    Then the exit code should be 1
